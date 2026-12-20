import { Hono } from "hono";
import { z } from "zod";
import { audit } from "../lib/audit.ts";
import { requireCapability } from "../lib/auth.ts";
import { parseBody } from "../lib/http.ts";
import { newId, nowIso } from "../lib/ids.ts";
import { assertWithinLimit, LimitError } from "../lib/limits.ts";
import { background } from "../lib/outbound.ts";
import { decryptSecrets, encryptSecrets } from "../lib/secrets.ts";
import { createTemplate, exchangeCode, listTemplates, phoneNumberInfo, registerNumber, subscribeApp } from "../providers/meta.ts";
import { checkTelnyxNumber } from "../providers/telnyx.ts";
import { configureTwilioNumber } from "../providers/twilio.ts";
import type { AppEnv, Env } from "../types.ts";
import { ownedDepartmentIds } from "./team.ts";

/**
 * Connecting numbers. Only the company's owner and admins can do this. WhatsApp goes
 * through Meta Embedded Signup (the company logs in to Meta and picks or creates its own
 * WhatsApp Business Account); SMS uses the company's own Twilio or Telnyx account.
 */
export const channelRoutes = new Hono<AppEnv>();

const e164 = z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Use international format, e.g. +13055550100");

channelRoutes.get("/", async (c) => {
  const rows = await c.env.DB
    .prepare(
      `SELECT id, kind, provider, display_number, label, status, default_department_id, waba_id, quality_rating, last_error, created_at
         FROM channels WHERE company_id = ? AND status != 'disconnected' ORDER BY created_at`,
    )
    .bind(c.get("auth").companyId)
    .all();
  return c.json({ channels: rows.results });
});

/** What the browser needs to open Meta's Embedded Signup popup. */
channelRoutes.get("/config", (c) =>
  c.json({
    whatsapp: {
      ready: !!(c.env.META_APP_ID && c.env.META_CONFIG_ID && c.env.META_APP_SECRET && c.env.ENCRYPTION_KEY),
      appId: c.env.META_APP_ID ?? "",
      configId: c.env.META_CONFIG_ID ?? "",
      graphVersion: c.env.META_GRAPH_VERSION || "v25.0",
    },
    sms: { ready: !!c.env.ENCRYPTION_KEY, providers: ["twilio", "telnyx"] },
    webhookBase: `${c.env.PUBLIC_ORIGIN.replace(/\/$/, "")}/webhooks`,
  }),
);

async function checkLimitAndDept(c: any, kind: "whatsapp" | "sms", defaultDepartmentId?: string): Promise<Response | null> {
  const auth = c.get("auth");
  try {
    await assertWithinLimit(c.env.DB, auth.companyId, auth.plan, kind === "whatsapp" ? "whatsappNumbers" : "smsNumbers");
  } catch (e) {
    if (e instanceof LimitError) return c.json({ error: e.message, limit: e.key, max: e.limit }, 402);
    throw e;
  }
  if (defaultDepartmentId && (await ownedDepartmentIds(c.env.DB, auth.companyId, [defaultDepartmentId])) === null) return c.json({ error: "Unknown department" }, 400);
  return null;
}

const signupSchema = z.object({
  code: z.string().min(10).max(2000),
  wabaId: z.string().regex(/^\d+$/),
  phoneNumberId: z.string().regex(/^\d+$/),
  businessId: z.string().regex(/^\d*$/).default(""),
  label: z.string().trim().max(60).default(""),
  defaultDepartmentId: z.string().optional(),
});

/**
 * Finish Embedded Signup: swap the code for the company's business token, subscribe our
 * app to their WhatsApp account's webhooks, register the number and store it encrypted.
 */
channelRoutes.post("/whatsapp/embedded-signup", requireCapability("channels.manage"), async (c) => {
  const body = await parseBody(c, signupSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  const env = c.env;
  if (!env.META_APP_ID || !env.META_APP_SECRET || !env.ENCRYPTION_KEY) return c.json({ error: "WhatsApp connection is not set up on this server yet" }, 503);
  const blocked = await checkLimitAndDept(c, "whatsapp", body.data.defaultDepartmentId);
  if (blocked) return blocked;
  const taken = await db.prepare("SELECT company_id FROM channels WHERE kind = 'whatsapp' AND external_id = ? AND status != 'disconnected'").bind(body.data.phoneNumberId).first<{ company_id: string }>();
  if (taken) return c.json({ error: taken.company_id === auth.companyId ? "This number is already connected" : "This number is connected to another company" }, 409);

  let token: string;
  let info: { display: string; name: string; quality: string };
  const pin = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0]! % 900000));
  try {
    token = await exchangeCode(env, body.data.code);
    await subscribeApp(env, token, body.data.wabaId);
    await registerNumber(env, token, body.data.phoneNumberId, pin);
    info = await phoneNumberInfo(env, token, body.data.phoneNumberId);
  } catch (e) {
    await audit(db, { companyId: auth.companyId, userId: auth.userId, action: "channel.connect_failed", detail: { kind: "whatsapp", error: (e as Error).message } });
    return c.json({ error: `Meta: ${(e as Error).message}` }, 502);
  }
  const id = newId("chn");
  const old = await db.prepare("SELECT id FROM channels WHERE kind = 'whatsapp' AND external_id = ? AND status = 'disconnected'").bind(body.data.phoneNumberId).first<{ id: string }>();
  if (old) await db.prepare("UPDATE channels SET external_id = '' WHERE id = ?").bind(old.id).run();
  await db
    .prepare(
      `INSERT INTO channels (id, company_id, kind, provider, display_number, label, default_department_id, connected_by_user_id, external_id,
                             waba_id, business_id, quality_rating, status, secrets_encrypted, updated_at)
       VALUES (?, ?, 'whatsapp', 'meta', ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .bind(id, auth.companyId, info.display || "WhatsApp", body.data.label || info.name, body.data.defaultDepartmentId ?? null, auth.userId,
      body.data.phoneNumberId, body.data.wabaId, body.data.businessId, info.quality, await encryptSecrets(env.ENCRYPTION_KEY, { token, pin }), nowIso())
    .run();
  await audit(db, { companyId: auth.companyId, userId: auth.userId, action: "channel.connected", target: id, detail: { kind: "whatsapp", number: info.display } });
  await background(c, submitDraftTemplates(env, auth.companyId, id));
  return c.json({ id, status: "active", displayNumber: info.display, verifiedName: info.name }, 201);
});

const smsSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("twilio"),
    phoneNumber: e164,
    accountSid: z.string().trim().regex(/^AC[0-9a-fA-F]{32}$/, "Account SID starts with AC"),
    authToken: z.string().trim().min(16).max(64),
    label: z.string().trim().max(60).default(""),
    defaultDepartmentId: z.string().optional(),
  }),
  z.object({
    provider: z.literal("telnyx"),
    phoneNumber: e164,
    apiKey: z.string().trim().min(10).max(200),
    publicKey: z.string().trim().min(40).max(64),
    messagingProfileId: z.string().trim().max(64).optional(),
    label: z.string().trim().max(60).default(""),
    defaultDepartmentId: z.string().optional(),
  }),
]);

/** Connect an SMS number from the company's own Twilio or Telnyx account. We set its webhook for them. */
channelRoutes.post("/sms", requireCapability("channels.manage"), async (c) => {
  const body = await parseBody(c, smsSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const env = c.env;
  if (!env.ENCRYPTION_KEY) return c.json({ error: "SMS connection is not set up on this server yet" }, 503);
  const blocked = await checkLimitAndDept(c, "sms", body.data.defaultDepartmentId);
  if (blocked) return blocked;
  const taken = await env.DB.prepare("SELECT 1 FROM channels WHERE kind = 'sms' AND display_number = ? AND status = 'active'").bind(body.data.phoneNumber).first();
  if (taken) return c.json({ error: "This number is already connected" }, 409);
  const id = newId("chn");
  const origin = env.PUBLIC_ORIGIN.replace(/\/$/, "");
  let externalId = "";
  let secrets: Record<string, string>;
  try {
    if (body.data.provider === "twilio") {
      secrets = { accountSid: body.data.accountSid, authToken: body.data.authToken };
      externalId = (await configureTwilioNumber({ accountSid: body.data.accountSid, authToken: body.data.authToken }, body.data.phoneNumber, `${origin}/webhooks/twilio/${id}`)).sid;
    } else {
      secrets = { apiKey: body.data.apiKey, publicKey: body.data.publicKey, ...(body.data.messagingProfileId ? { messagingProfileId: body.data.messagingProfileId } : {}) };
      await checkTelnyxNumber({ apiKey: body.data.apiKey, publicKey: body.data.publicKey }, body.data.phoneNumber);
      externalId = `telnyx:${body.data.phoneNumber}`;
    }
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
  await env.DB
    .prepare(
      `INSERT INTO channels (id, company_id, kind, provider, display_number, label, default_department_id, connected_by_user_id, external_id, status, secrets_encrypted, updated_at)
       VALUES (?, ?, 'sms', ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .bind(id, auth.companyId, body.data.provider, body.data.phoneNumber, body.data.label, body.data.defaultDepartmentId ?? null, auth.userId, `${externalId}:${id}`,
      await encryptSecrets(env.ENCRYPTION_KEY, secrets), nowIso())
    .run();
  await audit(env.DB, { companyId: auth.companyId, userId: auth.userId, action: "channel.connected", target: id, detail: { kind: "sms", provider: body.data.provider } });
  return c.json({
    id,
    status: "active",
    webhookUrl: body.data.provider === "telnyx" ? `${origin}/webhooks/telnyx/${id}` : `${origin}/webhooks/twilio/${id}`,
  }, 201);
});

channelRoutes.patch("/:id", requireCapability("channels.manage"), async (c) => {
  const body = await parseBody(c, z.object({ label: z.string().trim().max(60).optional(), defaultDepartmentId: z.string().nullable().optional() }));
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  if (body.data.defaultDepartmentId && (await ownedDepartmentIds(c.env.DB, auth.companyId, [body.data.defaultDepartmentId])) === null) return c.json({ error: "Unknown department" }, 400);
  const res = await c.env.DB
    .prepare(
      `UPDATE channels SET label = COALESCE(?, label),
              default_department_id = CASE WHEN ? THEN ? ELSE default_department_id END, updated_at = ?
        WHERE id = ? AND company_id = ?`,
    )
    .bind(body.data.label ?? null, body.data.defaultDepartmentId !== undefined ? 1 : 0, body.data.defaultDepartmentId ?? null, nowIso(), c.req.param("id"), auth.companyId)
    .run();
  if (!res.meta.changes) return c.json({ error: "Number not found" }, 404);
  return c.json({ ok: true });
});

/** Disconnect a number: we stop sending and receiving and delete its stored credentials. */
channelRoutes.delete("/:id", requireCapability("channels.manage"), async (c) => {
  const auth = c.get("auth");
  const res = await c.env.DB
    .prepare("UPDATE channels SET status = 'disconnected', secrets_encrypted = '', updated_at = ? WHERE id = ? AND company_id = ? AND status != 'disconnected'")
    .bind(nowIso(), c.req.param("id"), auth.companyId)
    .run();
  if (!res.meta.changes) return c.json({ error: "Number not found" }, 404);
  await audit(c.env.DB, { companyId: auth.companyId, userId: auth.userId, action: "channel.disconnected", target: c.req.param("id") });
  return c.json({ ok: true });
});

/* ---------------- WhatsApp templates ---------------- */

channelRoutes.get("/templates", async (c) => {
  const rows = await c.env.DB
    .prepare("SELECT id, name, language, category, body, param_count, status, rejected_reason, updated_at FROM wa_templates WHERE company_id = ? ORDER BY name, language")
    .bind(c.get("auth").companyId)
    .all();
  return c.json({ templates: rows.results });
});

const sampleValues = ["Maria", "Vista Homes", "123 Main St", "Friday 3 PM", "$450"];

/** Submit draft templates to Meta for approval. */
export async function submitDraftTemplates(env: Env, companyId: string, channelId: string): Promise<number> {
  const ch = await env.DB.prepare("SELECT waba_id, secrets_encrypted FROM channels WHERE id = ? AND company_id = ? AND status = 'active'").bind(channelId, companyId).first<{ waba_id: string; secrets_encrypted: string }>();
  if (!ch?.waba_id) return 0;
  const { token } = await decryptSecrets(env.ENCRYPTION_KEY, ch.secrets_encrypted);
  const drafts = await env.DB.prepare("SELECT id, name, language, category, body, param_count FROM wa_templates WHERE company_id = ? AND status = 'draft'").bind(companyId).all<{ id: string; name: string; language: string; category: string; body: string; param_count: number }>();
  let n = 0;
  for (const t of drafts.results) {
    try {
      const r = await createTemplate(env, token ?? "", ch.waba_id, { ...t, examples: sampleValues.slice(0, t.param_count) });
      await env.DB.prepare("UPDATE wa_templates SET status = ?, external_id = ?, channel_id = ?, updated_at = ? WHERE id = ?").bind(r.status === "approved" ? "approved" : "pending", r.id, channelId, nowIso(), t.id).run();
      n++;
    } catch (e) {
      const msg = (e as Error).message;
      // Meta reports a duplicate when the template already exists in the account; a sync picks up its real status.
      await env.DB.prepare("UPDATE wa_templates SET status = ?, rejected_reason = ?, channel_id = ?, updated_at = ? WHERE id = ?").bind(/already exists/i.test(msg) ? "pending" : "rejected", msg.slice(0, 300), channelId, nowIso(), t.id).run();
    }
  }
  return n;
}

/** Pull approval status from Meta, and submit anything still in draft. */
channelRoutes.post("/templates/sync", requireCapability("channels.manage"), async (c) => {
  const auth = c.get("auth");
  const env = c.env;
  const ch = await env.DB.prepare("SELECT id, waba_id, secrets_encrypted FROM channels WHERE company_id = ? AND kind = 'whatsapp' AND status = 'active' ORDER BY created_at LIMIT 1").bind(auth.companyId).first<{ id: string; waba_id: string; secrets_encrypted: string }>();
  if (!ch) return c.json({ error: "Connect WhatsApp first" }, 409);
  const submitted = await submitDraftTemplates(env, auth.companyId, ch.id);
  const { token } = await decryptSecrets(env.ENCRYPTION_KEY, ch.secrets_encrypted);
  let remote;
  try {
    remote = await listTemplates(env, token ?? "", ch.waba_id);
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
  const stmts = remote.map((t) =>
    env.DB
      .prepare(
        `INSERT INTO wa_templates (id, company_id, channel_id, name, language, category, body, param_count, status, external_id, rejected_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (company_id, name, language) DO UPDATE SET status = excluded.status, external_id = excluded.external_id,
           rejected_reason = excluded.rejected_reason, body = excluded.body, param_count = excluded.param_count, updated_at = datetime('now')`,
      )
      .bind(newId("tpl"), auth.companyId, ch.id, t.name, t.language, t.category, t.body, Math.max(0, ...[...t.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]))),
        t.status, t.id, t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : ""),
  );
  if (stmts.length) await env.DB.batch(stmts);
  return c.json({ submitted, synced: remote.length });
});
