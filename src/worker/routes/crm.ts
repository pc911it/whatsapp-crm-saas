import { Hono } from "hono";
import { z } from "zod";
import { contactTypeFields, getPack, validateFields } from "../../shared/packs/index.ts";
import { audit } from "../lib/audit.ts";
import { requireCapability } from "../lib/auth.ts";
import { json, parseBody } from "../lib/http.ts";
import { newId, nowIso } from "../lib/ids.ts";
import { assertWithinLimit, LimitError } from "../lib/limits.ts";
import { runAutomations } from "../lib/automations.ts";
import { addNote, conversationFor, sendText } from "../lib/messaging.ts";
import { background } from "../lib/outbound.ts";
import { can } from "../lib/permissions.ts";
import type { AppEnv, AuthContext } from "../types.ts";

export const crmRoutes = new Hono<AppEnv>();

const phone = z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Use international format, e.g. +13055550100");

/* ---------------- Contacts ---------------- */

/**
 * Which clients a user may see. Admins and managers see everyone; agents and viewers see
 * clients they own or whose chat is in one of their departments or assigned to them.
 */
export function contactVisibility(auth: AuthContext): { sql: string; args: unknown[] } {
  if (can(auth.role, "conversations.viewAll")) return { sql: "", args: [] };
  const d = auth.departmentIds;
  const inDept = d.length ? ` OR cv.department_id IN (${d.map(() => "?").join(",")})` : "";
  return {
    sql: ` AND (contacts.owner_user_id = ? OR EXISTS (SELECT 1 FROM conversations cv WHERE cv.contact_id = contacts.id AND cv.company_id = contacts.company_id AND (cv.assigned_user_id = ?${inDept})))`,
    args: [auth.userId, auth.userId, ...d],
  };
}

async function visibleContact(db: D1Database, auth: AuthContext, id: string): Promise<Record<string, string> | null> {
  const v = contactVisibility(auth);
  return db.prepare(`SELECT * FROM contacts WHERE id = ? AND company_id = ?${v.sql}`).bind(id, auth.companyId, ...v.args).first<Record<string, string>>();
}

crmRoutes.get("/contacts", async (c) => {
  const auth = c.get("auth");
  const { companyId } = auth;
  const v = contactVisibility(auth);
  const q = (c.req.query("q") ?? "").trim();
  const type = c.req.query("type") ?? "";
  const like = `%${q}%`;
  const rows = await c.env.DB
    .prepare(
      `SELECT * FROM contacts WHERE company_id = ?${v.sql}
         AND (? = '' OR full_name LIKE ? OR phone_e164 LIKE ? OR email LIKE ?)
         AND (? = '' OR contact_type = ?)
       ORDER BY updated_at DESC LIMIT 200`,
    )
    .bind(companyId, ...v.args, q, like, like, like, type, type)
    .all<Record<string, string>>();
  return c.json({ contacts: rows.results.map(present) });
});

crmRoutes.get("/contacts/:id", async (c) => {
  const row = await visibleContact(c.env.DB, c.get("auth"), c.req.param("id"));
  if (!row) return c.json({ error: "Contact not found" }, 404);
  return c.json({ contact: present(row) });
});

const contactSchema = z.object({
  contactType: z.string().min(1),
  fullName: z.string().trim().min(1).max(160),
  phone: phone.optional(),
  email: z.string().trim().email().optional().or(z.literal("")),
  language: z.enum(["en", "es"]).default("en"),
  preferredChannel: z.enum(["whatsapp", "sms"]).default("whatsapp"),
  whatsappOptIn: z.boolean().default(false),
  smsOptIn: z.boolean().default(false),
  source: z.string().max(80).default(""),
  tags: z.array(z.string().max(40)).max(30).default([]),
  fields: z.record(z.unknown()).default({}),
});

crmRoutes.post("/contacts", requireCapability("contacts.write"), async (c) => {
  const body = await parseBody(c, contactSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  const defs = contactTypeFields(getPack(auth.industry), body.data.contactType);
  if (!defs) return c.json({ error: "Unknown contact type for this industry" }, 400);
  const fields = validateFields(defs, body.data.fields);
  if (!fields.ok) return c.json({ error: "Invalid fields", issues: fields.errors }, 400);
  try {
    await assertWithinLimit(db, auth.companyId, auth.plan, "contacts");
  } catch (e) {
    if (e instanceof LimitError) return c.json({ error: e.message }, 402);
    throw e;
  }
  const id = newId("con");
  const d = body.data;
  try {
    await db
      .prepare(
        `INSERT INTO contacts (id, company_id, contact_type, full_name, phone_e164, email, language, preferred_channel,
                               whatsapp_opt_in, sms_opt_in, source, tags_json, fields_json, owner_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, auth.companyId, d.contactType, d.fullName, d.phone ?? "", d.email ?? "", d.language, d.preferredChannel,
        d.whatsappOptIn ? 1 : 0, d.smsOptIn ? 1 : 0, d.source, JSON.stringify(d.tags), JSON.stringify(fields.value), auth.userId)
      .run();
  } catch {
    return c.json({ error: "A contact with this phone number already exists" }, 409);
  }
  return c.json({ id }, 201);
});

crmRoutes.patch("/contacts/:id", requireCapability("contacts.write"), async (c) => {
  const body = await parseBody(c, contactSchema.partial());
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  const existing = (await visibleContact(db, auth, c.req.param("id"))) as { contact_type: string; fields_json: string } | null;
  if (!existing) return c.json({ error: "Contact not found" }, 404);
  const type = body.data.contactType ?? existing.contact_type;
  let fieldsJson: string | null = null;
  if (body.data.fields || body.data.contactType) {
    const defs = contactTypeFields(getPack(auth.industry), type);
    if (!defs) return c.json({ error: "Unknown contact type for this industry" }, 400);
    const merged = { ...json(existing.fields_json), ...(body.data.fields ?? {}) };
    const fields = validateFields(defs, merged, { partial: true });
    if (!fields.ok) return c.json({ error: "Invalid fields", issues: fields.errors }, 400);
    fieldsJson = JSON.stringify(fields.value);
  }
  const d = body.data;
  const bool = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
  await db
    .prepare(
      `UPDATE contacts SET contact_type = ?, full_name = COALESCE(?, full_name), phone_e164 = COALESCE(?, phone_e164),
              email = COALESCE(?, email), language = COALESCE(?, language), preferred_channel = COALESCE(?, preferred_channel),
              whatsapp_opt_in = COALESCE(?, whatsapp_opt_in), sms_opt_in = COALESCE(?, sms_opt_in),
              tags_json = COALESCE(?, tags_json), fields_json = COALESCE(?, fields_json), updated_at = ?
        WHERE id = ? AND company_id = ?`,
    )
    .bind(type, d.fullName ?? null, d.phone ?? null, d.email ?? null, d.language ?? null, d.preferredChannel ?? null,
      bool(d.whatsappOptIn), bool(d.smsOptIn), d.tags ? JSON.stringify(d.tags) : null, fieldsJson, nowIso(), c.req.param("id"), auth.companyId)
    .run();
  return c.json({ ok: true });
});

/* ---------------- Pipelines and deals ---------------- */

crmRoutes.get("/pipelines", async (c) => {
  const auth = c.get("auth");
  const { companyId } = auth;
  const v = contactVisibility(auth);
  const db = c.env.DB;
  const [pipelines, stages, deals] = await Promise.all([
    db.prepare("SELECT * FROM pipelines WHERE company_id = ? ORDER BY position").bind(companyId).all<Record<string, unknown>>(),
    db.prepare("SELECT * FROM pipeline_stages WHERE company_id = ? ORDER BY position").bind(companyId).all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT d.id, d.pipeline_id, d.stage_id, d.title, d.value_cents, d.owner_user_id, d.stage_changed_at,
                contacts.id AS contact_id, contacts.full_name AS contact_name, contacts.preferred_channel
           FROM deals d JOIN contacts ON contacts.id = d.contact_id AND contacts.company_id = d.company_id
          WHERE d.company_id = ?${v.sql.replace(/contacts\.owner_user_id = \?/, "(contacts.owner_user_id = ? OR d.owner_user_id = ?)")} ORDER BY d.stage_changed_at DESC`,
      )
      .bind(companyId, ...(v.args.length ? [v.args[0], ...v.args] : []))
      .all<Record<string, unknown>>(),
  ]);
  return c.json({
    pipelines: pipelines.results.map((p) => ({
      ...p,
      stages: stages.results.filter((s) => s.pipeline_id === p.id).map((s) => ({ ...s, deals: deals.results.filter((d) => d.stage_id === s.id) })),
    })),
  });
});

const dealSchema = z.object({
  pipelineId: z.string(),
  stageId: z.string().optional(),
  contactId: z.string(),
  recordId: z.string().optional(),
  title: z.string().trim().min(1).max(160),
  valueCents: z.number().int().min(0).default(0),
});

crmRoutes.post("/deals", requireCapability("deals.write"), async (c) => {
  const body = await parseBody(c, dealSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  const d = body.data;
  const [contact, stage] = await Promise.all([
    visibleContact(db, auth, d.contactId),
    d.stageId
      ? db.prepare("SELECT id FROM pipeline_stages WHERE id = ? AND pipeline_id = ? AND company_id = ?").bind(d.stageId, d.pipelineId, auth.companyId).first<{ id: string }>()
      : db.prepare("SELECT id FROM pipeline_stages WHERE pipeline_id = ? AND company_id = ? ORDER BY position LIMIT 1").bind(d.pipelineId, auth.companyId).first<{ id: string }>(),
  ]);
  if (!contact) return c.json({ error: "Contact not found" }, 404);
  if (!stage) return c.json({ error: "Pipeline or stage not found" }, 404);
  const id = newId("dea");
  await db
    .prepare("INSERT INTO deals (id, company_id, pipeline_id, stage_id, contact_id, record_id, title, value_cents, owner_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, auth.companyId, d.pipelineId, stage.id, d.contactId, d.recordId ?? null, d.title, d.valueCents, auth.userId)
    .run();
  return c.json({ id }, 201);
});

/**
 * Move a deal to another stage. If the stage has a client message, it is queued to the
 * client's conversation in their language (sending happens once channels are live).
 */
crmRoutes.post("/deals/:id/move", requireCapability("deals.write"), async (c) => {
  const body = await parseBody(c, z.object({ stageId: z.string(), notifyClient: z.boolean().default(true) }));
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  const deal = await db.prepare("SELECT id, pipeline_id, contact_id FROM deals WHERE id = ? AND company_id = ?").bind(c.req.param("id"), auth.companyId).first<{ id: string; pipeline_id: string; contact_id: string }>();
  if (!deal) return c.json({ error: "Deal not found" }, 404);
  const stage = await db
    .prepare("SELECT id, name, client_message_en, client_message_es FROM pipeline_stages WHERE id = ? AND pipeline_id = ? AND company_id = ?")
    .bind(body.data.stageId, deal.pipeline_id, auth.companyId)
    .first<{ id: string; name: string; client_message_en: string; client_message_es: string }>();
  if (!stage) return c.json({ error: "Stage not found in this pipeline" }, 404);
  const now = nowIso();
  await db.prepare("UPDATE deals SET stage_id = ?, stage_changed_at = ? WHERE id = ? AND company_id = ?").bind(stage.id, now, deal.id, auth.companyId).run();

  let queuedMessageId: string | null = null;
  let notice: string | null = null;
  if (body.data.notifyClient && (stage.client_message_en || stage.client_message_es)) {
    const contact = await db.prepare("SELECT language FROM contacts WHERE id = ? AND company_id = ?").bind(deal.contact_id, auth.companyId).first<{ language: string }>();
    const text = contact?.language === "es" && stage.client_message_es ? stage.client_message_es : stage.client_message_en;
    const conversationId = await conversationFor(db, auth.companyId, deal.contact_id);
    const sent = await sendText(c.env, { companyId: auth.companyId, conversationId, body: text, authorUserId: auth.userId });
    if (sent.ok) queuedMessageId = sent.messageId;
    else {
      notice = sent.error;
      await addNote(db, auth.companyId, conversationId, `Stage update for "${stage.name}" was not sent: ${sent.error}`, auth.userId);
    }
  }
  const keys = await db
    .prepare("SELECT p.pack_key AS pipeline_key, s.pack_key AS stage_key FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id WHERE s.id = ? AND s.company_id = ?")
    .bind(stage.id, auth.companyId)
    .first<{ pipeline_key: string; stage_key: string }>();
  if (keys) {
    await background(c, runAutomations(c.env, auth.companyId, { type: "stage_entered", pipelineKey: keys.pipeline_key, stageKey: keys.stage_key, dealId: deal.id, contactId: deal.contact_id }));
  }
  await audit(db, { companyId: auth.companyId, userId: auth.userId, action: "deal.moved", target: deal.id, detail: { stage: stage.name } });
  return c.json({ ok: true, stage: stage.name, queuedMessageId, notice });
});

/* ---------------- Records (properties, jobs, tax returns, documents) ---------------- */

crmRoutes.get("/records", async (c) => {
  const { companyId } = c.get("auth");
  const type = c.req.query("type") ?? "";
  const rows = await c.env.DB
    .prepare("SELECT * FROM records WHERE company_id = ? AND (? = '' OR record_type = ?) ORDER BY updated_at DESC LIMIT 200")
    .bind(companyId, type, type)
    .all<Record<string, string>>();
  return c.json({ records: rows.results.map((r) => ({ ...r, fields: json(r.fields_json) })) });
});

const recordSchema = z.object({
  recordType: z.string(),
  title: z.string().trim().min(1).max(200),
  status: z.string().max(40).default(""),
  contactId: z.string().optional(),
  fields: z.record(z.unknown()).default({}),
});

crmRoutes.post("/records", requireCapability("contacts.write"), async (c) => {
  const body = await parseBody(c, recordSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const def = getPack(auth.industry).recordTypes.find((r) => r.key === body.data.recordType);
  if (!def) return c.json({ error: "Unknown record type for this industry" }, 400);
  if (body.data.status && !def.statuses.includes(body.data.status)) return c.json({ error: `Status must be one of: ${def.statuses.join(", ")}` }, 400);
  const fields = validateFields(def.fields, body.data.fields);
  if (!fields.ok) return c.json({ error: "Invalid fields", issues: fields.errors }, 400);
  if (body.data.contactId) {
    const owned = await c.env.DB.prepare("SELECT 1 FROM contacts WHERE id = ? AND company_id = ?").bind(body.data.contactId, auth.companyId).first();
    if (!owned) return c.json({ error: "Contact not found" }, 404);
  }
  const id = newId("rec");
  await c.env.DB
    .prepare("INSERT INTO records (id, company_id, record_type, title, status, contact_id, fields_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, auth.companyId, def.key, body.data.title, body.data.status || def.statuses[0], body.data.contactId ?? null, JSON.stringify(fields.value))
    .run();
  await audit(c.env.DB, { companyId: auth.companyId, userId: auth.userId, action: "record.created", target: id });
  return c.json({ id }, 201);
});

function present(row: Record<string, string>) {
  const { tags_json, fields_json, ...rest } = row;
  return { ...rest, tags: json(tags_json, []), fields: json(fields_json) };
}

/* ---------------- Tasks ---------------- */

crmRoutes.get("/tasks", async (c) => {
  const auth = c.get("auth");
  const mine = c.req.query("mine") === "1" || !can(auth.role, "conversations.viewAll");
  const done = c.req.query("done") === "1";
  const rows = await c.env.DB
    .prepare(
      `SELECT t.*, ct.full_name AS contact_name, u.full_name AS assigned_name FROM tasks t
         LEFT JOIN contacts ct ON ct.id = t.contact_id AND ct.company_id = t.company_id
         LEFT JOIN users u ON u.id = t.assigned_user_id
        WHERE t.company_id = ? AND (? = 0 OR t.assigned_user_id = ? OR t.assigned_user_id IS NULL)
          AND ((? = 1 AND t.done_at IS NOT NULL) OR (? = 0 AND t.done_at IS NULL))
        ORDER BY t.due_at IS NULL, t.due_at LIMIT 200`,
    )
    .bind(auth.companyId, mine ? 1 : 0, auth.userId, done ? 1 : 0, done ? 1 : 0)
    .all();
  return c.json({ tasks: rows.results });
});

crmRoutes.post("/tasks", requireCapability("contacts.write"), async (c) => {
  const body = await parseBody(c, z.object({ title: z.string().trim().min(1).max(200), contactId: z.string().optional(), dueAt: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(), assignedUserId: z.string().optional() }));
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  if (body.data.contactId && !(await visibleContact(db, auth, body.data.contactId))) return c.json({ error: "Contact not found" }, 404);
  if (body.data.assignedUserId && !(await db.prepare("SELECT 1 FROM memberships WHERE company_id = ? AND user_id = ? AND is_active = 1").bind(auth.companyId, body.data.assignedUserId).first())) {
    return c.json({ error: "That person is not on the team" }, 400);
  }
  const id = newId("tsk");
  await db
    .prepare("INSERT INTO tasks (id, company_id, title, contact_id, assigned_user_id, due_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, auth.companyId, body.data.title, body.data.contactId ?? null, body.data.assignedUserId ?? auth.userId, body.data.dueAt?.replace("T", " ").slice(0, 19) ?? null)
    .run();
  return c.json({ id }, 201);
});

crmRoutes.patch("/tasks/:id", requireCapability("contacts.write"), async (c) => {
  const body = await parseBody(c, z.object({ done: z.boolean() }));
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const res = await c.env.DB
    .prepare("UPDATE tasks SET done_at = ? WHERE id = ? AND company_id = ?")
    .bind(body.data.done ? nowIso() : null, c.req.param("id"), auth.companyId)
    .run();
  if (!res.meta.changes) return c.json({ error: "Task not found" }, 404);
  return c.json({ ok: true });
});

/* ---------------- Automations ---------------- */

crmRoutes.get("/automations", async (c) => {
  const auth = c.get("auth");
  const pack = getPack(auth.industry);
  const rows = await c.env.DB.prepare("SELECT id, pack_key, name, enabled, runs_count, trigger_json, actions_json FROM automations WHERE company_id = ? ORDER BY created_at").bind(auth.companyId).all<Record<string, string | number>>();
  return c.json({
    automations: rows.results.map((r) => ({
      id: r.id,
      key: r.pack_key,
      name: r.name,
      enabled: !!r.enabled,
      runs: r.runs_count,
      description: pack.automations.find((a) => a.key === r.pack_key)?.description ?? "",
      trigger: json(String(r.trigger_json)),
      actions: json(String(r.actions_json), []),
    })),
  });
});

crmRoutes.patch("/automations/:id", requireCapability("automations.manage"), async (c) => {
  const body = await parseBody(c, z.object({ enabled: z.boolean() }));
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  if (body.data.enabled) {
    try {
      await assertWithinLimit(c.env.DB, auth.companyId, auth.plan, "activeAutomations");
    } catch (e) {
      if (e instanceof LimitError) return c.json({ error: e.message }, 402);
      throw e;
    }
  }
  const res = await c.env.DB.prepare("UPDATE automations SET enabled = ? WHERE id = ? AND company_id = ?").bind(body.data.enabled ? 1 : 0, c.req.param("id"), auth.companyId).run();
  if (!res.meta.changes) return c.json({ error: "Automation not found" }, 404);
  await audit(c.env.DB, { companyId: auth.companyId, userId: auth.userId, action: "automation.toggled", target: c.req.param("id"), detail: body.data });
  return c.json({ ok: true });
});

/* ---------------- Company settings ---------------- */

crmRoutes.patch("/company", requireCapability("company.manage"), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      name: z.string().trim().min(2).max(120).optional(),
      timezone: z.string().max(60).optional(),
      defaultLanguage: z.enum(["en", "es"]).optional(),
      reviewLink: z.string().url().max(300).or(z.literal("")).optional(),
      bookingLink: z.string().url().max(300).or(z.literal("")).optional(),
    }),
  );
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const d = body.data;
  await c.env.DB
    .prepare(
      `UPDATE companies SET name = COALESCE(?, name), timezone = COALESCE(?, timezone), default_language = COALESCE(?, default_language),
              review_link = COALESCE(?, review_link), booking_link = COALESCE(?, booking_link) WHERE id = ?`,
    )
    .bind(d.name ?? null, d.timezone ?? null, d.defaultLanguage ?? null, d.reviewLink ?? null, d.bookingLink ?? null, auth.companyId)
    .run();
  await audit(c.env.DB, { companyId: auth.companyId, userId: auth.userId, action: "company.updated", detail: d });
  return c.json({ ok: true });
});
