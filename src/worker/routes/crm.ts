import { Hono } from "hono";
import { z } from "zod";
import { contactTypeFields, getPack, validateFields } from "../../shared/packs/index.ts";
import { audit } from "../lib/audit.ts";
import { requireCapability } from "../lib/auth.ts";
import { json, parseBody } from "../lib/http.ts";
import { newId, nowIso } from "../lib/ids.ts";
import { assertWithinLimit, LimitError } from "../lib/limits.ts";
import type { AppEnv } from "../types.ts";

export const crmRoutes = new Hono<AppEnv>();

const phone = z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Use international format, e.g. +13055550100");

/* ---------------- Contacts ---------------- */

crmRoutes.get("/contacts", async (c) => {
  const { companyId } = c.get("auth");
  const q = (c.req.query("q") ?? "").trim();
  const type = c.req.query("type") ?? "";
  const like = `%${q}%`;
  const rows = await c.env.DB
    .prepare(
      `SELECT * FROM contacts WHERE company_id = ?
         AND (? = '' OR full_name LIKE ? OR phone_e164 LIKE ? OR email LIKE ?)
         AND (? = '' OR contact_type = ?)
       ORDER BY updated_at DESC LIMIT 200`,
    )
    .bind(companyId, q, like, like, like, type, type)
    .all<Record<string, string>>();
  return c.json({ contacts: rows.results.map(present) });
});

crmRoutes.get("/contacts/:id", async (c) => {
  const { companyId } = c.get("auth");
  const row = await c.env.DB.prepare("SELECT * FROM contacts WHERE id = ? AND company_id = ?").bind(c.req.param("id"), companyId).first<Record<string, string>>();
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
  const existing = await db.prepare("SELECT contact_type, fields_json FROM contacts WHERE id = ? AND company_id = ?").bind(c.req.param("id"), auth.companyId).first<{ contact_type: string; fields_json: string }>();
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
  const { companyId } = c.get("auth");
  const db = c.env.DB;
  const [pipelines, stages, deals] = await Promise.all([
    db.prepare("SELECT * FROM pipelines WHERE company_id = ? ORDER BY position").bind(companyId).all<Record<string, unknown>>(),
    db.prepare("SELECT * FROM pipeline_stages WHERE company_id = ? ORDER BY position").bind(companyId).all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT d.id, d.pipeline_id, d.stage_id, d.title, d.value_cents, d.owner_user_id, d.stage_changed_at,
                c.id AS contact_id, c.full_name AS contact_name, c.preferred_channel
           FROM deals d JOIN contacts c ON c.id = d.contact_id AND c.company_id = d.company_id
          WHERE d.company_id = ? ORDER BY d.stage_changed_at DESC`,
      )
      .bind(companyId)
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
    db.prepare("SELECT id FROM contacts WHERE id = ? AND company_id = ?").bind(d.contactId, auth.companyId).first(),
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
  if (body.data.notifyClient && (stage.client_message_en || stage.client_message_es)) {
    const contact = await db.prepare("SELECT language, preferred_channel FROM contacts WHERE id = ? AND company_id = ?").bind(deal.contact_id, auth.companyId).first<{ language: string; preferred_channel: string }>();
    const text = contact?.language === "es" && stage.client_message_es ? stage.client_message_es : stage.client_message_en;
    let convo = await db.prepare("SELECT id FROM conversations WHERE company_id = ? AND contact_id = ?").bind(auth.companyId, deal.contact_id).first<{ id: string }>();
    if (!convo) {
      convo = { id: newId("cnv") };
      const dept = await db.prepare("SELECT id FROM departments WHERE company_id = ? AND is_default = 1").bind(auth.companyId).first<{ id: string }>();
      await db.prepare("INSERT INTO conversations (id, company_id, contact_id, department_id) VALUES (?, ?, ?, ?)").bind(convo.id, auth.companyId, deal.contact_id, dept?.id ?? null).run();
    }
    queuedMessageId = newId("msg");
    await db
      .prepare("INSERT INTO messages (id, company_id, conversation_id, direction, channel, body, status, author_user_id) VALUES (?, ?, ?, 'outbound', ?, ?, 'queued', ?)")
      .bind(queuedMessageId, auth.companyId, convo.id, contact?.preferred_channel === "sms" ? "sms" : "whatsapp", text, auth.userId)
      .run();
  }
  await audit(db, { companyId: auth.companyId, userId: auth.userId, action: "deal.moved", target: deal.id, detail: { stage: stage.name } });
  return c.json({ ok: true, stage: stage.name, queuedMessageId });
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
