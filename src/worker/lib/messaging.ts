import type { TemplateParamSource } from "../../shared/packs/types.ts";
import type { Env } from "../types.ts";
import { chooseChannel } from "./channels.ts";
import { newId } from "./ids.ts";
import { deliverMessage, queueOutbound } from "./outbound.ts";

/**
 * High-level sending used by the inbox, pipelines and automations: picks WhatsApp or SMS,
 * respects opt-ins, opt-outs and the 24-hour window, queues and delivers.
 */

interface Target {
  conversationId: string;
  contactId: string;
  preferred: "whatsapp" | "sms";
  whatsappOptIn: boolean;
  smsOptIn: boolean;
  optedOut: boolean;
  lastInboundAt: string | null;
  language: string;
  hasWhatsapp: boolean;
  hasSms: boolean;
}

export async function loadTarget(db: D1Database, companyId: string, conversationId: string): Promise<Target | null> {
  const row = await db
    .prepare(
      `SELECT cv.id, ct.id AS contact_id, ct.preferred_channel, ct.whatsapp_opt_in, ct.sms_opt_in, ct.opted_out_at, ct.last_inbound_at, ct.language
         FROM conversations cv JOIN contacts ct ON ct.id = cv.contact_id AND ct.company_id = cv.company_id
        WHERE cv.id = ? AND cv.company_id = ?`,
    )
    .bind(conversationId, companyId)
    .first<Record<string, string | number | null>>();
  if (!row) return null;
  const chans = await db.prepare("SELECT kind FROM channels WHERE company_id = ? AND status = 'active'").bind(companyId).all<{ kind: string }>();
  return {
    conversationId,
    contactId: String(row.contact_id),
    preferred: row.preferred_channel === "sms" ? "sms" : "whatsapp",
    whatsappOptIn: !!row.whatsapp_opt_in,
    smsOptIn: !!row.sms_opt_in,
    optedOut: !!row.opted_out_at,
    lastInboundAt: (row.last_inbound_at as string | null) ?? null,
    language: String(row.language ?? "en"),
    hasWhatsapp: chans.results.some((c) => c.kind === "whatsapp"),
    hasSms: chans.results.some((c) => c.kind === "sms"),
  };
}

export type SendOutcome = { ok: true; messageId: string; channel: "whatsapp" | "sms"; status: string } | { ok: false; error: string; templateRequired?: boolean };

export async function sendText(
  env: Env,
  input: { companyId: string; conversationId: string; body: string; authorUserId: string | null; aiGenerated?: boolean; channel?: "whatsapp" | "sms" },
): Promise<SendOutcome> {
  const t = await loadTarget(env.DB, input.companyId, input.conversationId);
  if (!t) return { ok: false, error: "Conversation not found" };
  if (t.optedOut) return { ok: false, error: "This client opted out (STOP). They must reply START before you can message them." };
  const choice = chooseChannel({
    preferred: t.preferred,
    requested: input.channel,
    whatsappOptIn: t.whatsappOptIn,
    smsOptIn: t.smsOptIn,
    hasWhatsappChannel: t.hasWhatsapp,
    hasSmsChannel: t.hasSms,
    lastInboundAt: t.lastInboundAt,
  });
  if (choice.channel === null) return { ok: false, error: choice.reason };
  if (choice.channel === "whatsapp" && choice.mode === "template_required") {
    return { ok: false, error: "The 24-hour WhatsApp window is closed. Send an approved template or switch to SMS.", templateRequired: true };
  }
  const messageId = await queueOutbound(env.DB, {
    companyId: input.companyId,
    conversationId: input.conversationId,
    channel: choice.channel,
    payload: { type: "text", body: input.body },
    authorUserId: input.authorUserId,
    aiGenerated: input.aiGenerated,
  });
  const delivered = await deliverMessage(env, messageId);
  return { ok: true, messageId, channel: choice.channel, status: delivered.status };
}

export function fillTemplate(body: string, params: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, n) => params[Number(n) - 1] ?? "");
}

export function paramCount(body: string): number {
  return Math.max(0, ...[...body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])));
}

/** Resolve automatic template values. Returns null when any value needs a person (manual or empty). */
export async function resolveParams(
  db: D1Database,
  companyId: string,
  sources: TemplateParamSource[],
  ctx: { contactId: string; dealId?: string; userId?: string | null },
): Promise<string[] | null> {
  const [company, contact, deal, user] = await Promise.all([
    db.prepare("SELECT name, review_link, booking_link FROM companies WHERE id = ?").bind(companyId).first<{ name: string; review_link: string; booking_link: string }>(),
    db.prepare("SELECT full_name FROM contacts WHERE id = ? AND company_id = ?").bind(ctx.contactId, companyId).first<{ full_name: string }>(),
    ctx.dealId ? db.prepare("SELECT title FROM deals WHERE id = ? AND company_id = ?").bind(ctx.dealId, companyId).first<{ title: string }>() : null,
    ctx.userId ? db.prepare("SELECT full_name FROM users WHERE id = ?").bind(ctx.userId).first<{ full_name: string }>() : null,
  ]);
  const first = (name?: string | null) => (name ?? "").trim().split(/\s+/)[0] ?? "";
  const values = sources.map((s) => {
    switch (s) {
      case "contact.first_name": return contact?.full_name?.startsWith("+") ? "" : first(contact?.full_name);
      case "company.name": return company?.name ?? "";
      case "company.review_link": return company?.review_link ?? "";
      case "company.booking_link": return company?.booking_link ?? "";
      case "deal.title": return deal?.title ?? "";
      case "user.first_name": return first(user?.full_name);
      default: return "";
    }
  });
  return values.every(Boolean) ? values : null;
}

/**
 * Send a WhatsApp template (by its pack key) with values. Inside the 24-hour window or on SMS
 * the filled text is sent directly; outside the window an approved Meta template is required.
 */
export async function sendTemplate(
  env: Env,
  input: { companyId: string; conversationId: string; templateName: string; params: string[]; authorUserId: string | null },
): Promise<SendOutcome> {
  const db = env.DB;
  const t = await loadTarget(db, input.companyId, input.conversationId);
  if (!t) return { ok: false, error: "Conversation not found" };
  if (t.optedOut) return { ok: false, error: "This client opted out (STOP)." };
  const lang = t.language === "es" ? "es" : "en";
  const tpl = await db
    .prepare("SELECT name, language, body, status, param_count FROM wa_templates WHERE company_id = ? AND name = ? ORDER BY CASE WHEN language = ? THEN 0 ELSE 1 END LIMIT 1")
    .bind(input.companyId, input.templateName, lang)
    .first<{ name: string; language: string; body: string; status: string; param_count: number }>();
  if (!tpl) return { ok: false, error: "Template not found" };
  if (input.params.length < tpl.param_count || input.params.slice(0, tpl.param_count).some((p) => !p.trim())) {
    return { ok: false, error: `This template needs ${tpl.param_count} values` };
  }
  const body = fillTemplate(tpl.body, input.params);
  const choice = chooseChannel({
    preferred: t.preferred,
    whatsappOptIn: t.whatsappOptIn,
    smsOptIn: t.smsOptIn,
    hasWhatsappChannel: t.hasWhatsapp,
    hasSmsChannel: t.hasSms,
    lastInboundAt: t.lastInboundAt,
  });
  if (choice.channel === null) return { ok: false, error: choice.reason };
  let payload;
  if (choice.channel === "whatsapp" && choice.mode === "template_required") {
    if (tpl.status !== "approved") return { ok: false, error: "This template is not approved by Meta yet" };
    payload = { type: "template" as const, name: tpl.name, language: tpl.language, params: input.params.slice(0, tpl.param_count), body };
  } else {
    payload = { type: "text" as const, body };
  }
  const messageId = await queueOutbound(db, { companyId: input.companyId, conversationId: input.conversationId, channel: choice.channel, payload, authorUserId: input.authorUserId });
  const delivered = await deliverMessage(env, messageId);
  return { ok: true, messageId, channel: choice.channel, status: delivered.status };
}

/** Find or create the conversation for a contact (outbound-first, e.g. from a pipeline move). */
export async function conversationFor(db: D1Database, companyId: string, contactId: string): Promise<string> {
  const convo = await db.prepare("SELECT id FROM conversations WHERE company_id = ? AND contact_id = ?").bind(companyId, contactId).first<{ id: string }>();
  if (convo) return convo.id;
  const id = newId("cnv");
  const dept = await db.prepare("SELECT id FROM departments WHERE company_id = ? AND is_default = 1").bind(companyId).first<{ id: string }>();
  await db.prepare("INSERT INTO conversations (id, company_id, contact_id, department_id) VALUES (?, ?, ?, ?)").bind(id, companyId, contactId, dept?.id ?? null).run();
  return id;
}

export async function addNote(db: D1Database, companyId: string, conversationId: string, body: string, authorUserId: string | null = null): Promise<void> {
  await db
    .prepare("INSERT INTO messages (id, company_id, conversation_id, direction, channel, body, status, author_user_id) VALUES (?, ?, ?, 'note', 'internal', ?, 'sent', ?)")
    .bind(newId("msg"), companyId, conversationId, body, authorUserId)
    .run();
}
