import { Hono } from "hono";
import { z } from "zod";
import { audit } from "../lib/audit.ts";
import { requireCapability } from "../lib/auth.ts";
import { AiUnavailable, draftReply, summarize } from "../lib/ai.ts";
import { afterInbound } from "../lib/automations.ts";
import { whatsappWindowHoursLeft } from "../lib/channels.ts";
import { assertWithinLimit, incrementUsage, LimitError } from "../lib/limits.ts";
import { sendTemplate, sendText } from "../lib/messaging.ts";
import { background } from "../lib/outbound.ts";
import { parseBody } from "../lib/http.ts";
import { newId } from "../lib/ids.ts";
import { recordInbound } from "../lib/inbound.ts";
import { can, canReassign, canSeeConversation } from "../lib/permissions.ts";
import type { AppEnv, AuthContext } from "../types.ts";

export const inboxRoutes = new Hono<AppEnv>();

interface ConversationRow {
  id: string;
  contact_id: string;
  department_id: string | null;
  assigned_user_id: string | null;
  status: string;
  [k: string]: unknown;
}

/** SQL filter that limits conversations to what the signed-in user may see. */
export function visibility(auth: AuthContext): { sql: string; args: unknown[] } {
  if (can(auth.role, "conversations.viewAll")) return { sql: "", args: [] };
  const depts = auth.departmentIds;
  const inList = depts.length ? `cv.department_id IN (${depts.map(() => "?").join(",")}) OR ` : "";
  return { sql: ` AND (${inList}cv.assigned_user_id = ?)`, args: [...depts, auth.userId] };
}

async function loadVisibleConversation(db: D1Database, auth: AuthContext, id: string): Promise<ConversationRow | null> {
  const row = await db.prepare("SELECT * FROM conversations WHERE id = ? AND company_id = ?").bind(id, auth.companyId).first<ConversationRow>();
  if (!row || !canSeeConversation(auth, row)) return null;
  return row;
}

inboxRoutes.get("/conversations", async (c) => {
  const auth = c.get("auth");
  const v = visibility(auth);
  const dept = c.req.query("department") ?? "";
  const status = c.req.query("status") ?? "open";
  const mine = c.req.query("mine") === "1";
  const q = (c.req.query("q") ?? "").trim();
  const like = `%${q}%`;
  const rows = await c.env.DB
    .prepare(
      `SELECT cv.*, ct.full_name AS contact_name, ct.phone_e164, ct.preferred_channel, ct.last_inbound_at, ct.contact_type, ct.lead_score, ct.opted_out_at, ct.language,
              d.name AS department_name, d.color AS department_color, u.full_name AS assigned_name
         FROM conversations cv
         JOIN contacts ct ON ct.id = cv.contact_id AND ct.company_id = cv.company_id
         LEFT JOIN departments d ON d.id = cv.department_id
         LEFT JOIN users u ON u.id = cv.assigned_user_id
        WHERE cv.company_id = ?${v.sql}
          AND (? = '' OR cv.department_id = ?)
          AND (? = 'all' OR cv.status = ?)
          AND (? = 0 OR cv.assigned_user_id = ?)
          AND (? = '' OR ct.full_name LIKE ? OR ct.phone_e164 LIKE ? OR cv.last_message_preview LIKE ?)
        ORDER BY cv.last_message_at DESC LIMIT 200`,
    )
    .bind(auth.companyId, ...v.args, dept, dept, status, status, mine ? 1 : 0, auth.userId, q, like, like, like)
    .all<Record<string, string | null>>();
  return c.json({
    conversations: rows.results.map((r) => ({ ...r, whatsappWindowHoursLeft: whatsappWindowHoursLeft(r.last_inbound_at ?? null) })),
  });
});

inboxRoutes.get("/conversations/:id/messages", async (c) => {
  const auth = c.get("auth");
  const db = c.env.DB;
  const convo = await loadVisibleConversation(db, auth, c.req.param("id"));
  if (!convo) return c.json({ error: "Conversation not found" }, 404);
  const rows = await db
    .prepare(
      `SELECT m.*, u.full_name AS author_name FROM messages m LEFT JOIN users u ON u.id = m.author_user_id
        WHERE m.conversation_id = ? AND m.company_id = ? ORDER BY m.created_at, m.rowid`,
    )
    .bind(convo.id, auth.companyId)
    .all();
  await db.prepare("UPDATE conversations SET unread_count = 0 WHERE id = ? AND company_id = ?").bind(convo.id, auth.companyId).run();
  return c.json({ messages: rows.results });
});

const sendSchema = z.object({
  body: z.string().trim().min(1).max(4096),
  channel: z.enum(["whatsapp", "sms"]).optional(),
  aiGenerated: z.boolean().default(false),
});

/**
 * Send a reply. The platform picks WhatsApp while the 24-hour window is open, otherwise
 * SMS, otherwise tells the agent a WhatsApp template is required, then delivers it
 * through the company's own number.
 */
inboxRoutes.post("/conversations/:id/messages", requireCapability("messages.send"), async (c) => {
  const body = await parseBody(c, sendSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const convo = await loadVisibleConversation(c.env.DB, auth, c.req.param("id"));
  if (!convo) return c.json({ error: "Conversation not found" }, 404);
  const res = await sendText(c.env, { companyId: auth.companyId, conversationId: convo.id, body: body.data.body, authorUserId: auth.userId, aiGenerated: body.data.aiGenerated, channel: body.data.channel });
  if (!res.ok) return c.json({ error: res.error, templateRequired: res.templateRequired ?? false }, 409);
  return c.json({ id: res.messageId, channel: res.channel, status: res.status }, 201);
});

/** Send an approved WhatsApp template (needed after the 24-hour window closes). */
inboxRoutes.post("/conversations/:id/template", requireCapability("messages.send"), async (c) => {
  const body = await parseBody(c, z.object({ name: z.string().min(1).max(512), params: z.array(z.string().max(1000)).max(10).default([]) }));
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const convo = await loadVisibleConversation(c.env.DB, auth, c.req.param("id"));
  if (!convo) return c.json({ error: "Conversation not found" }, 404);
  const res = await sendTemplate(c.env, { companyId: auth.companyId, conversationId: convo.id, templateName: body.data.name, params: body.data.params, authorUserId: auth.userId });
  if (!res.ok) return c.json({ error: res.error }, 409);
  return c.json({ id: res.messageId, channel: res.channel, status: res.status }, 201);
});

/** AI: draft the next reply for the agent to review and edit before sending. */
inboxRoutes.post("/conversations/:id/ai/draft", requireCapability("messages.send"), async (c) => {
  const auth = c.get("auth");
  const db = c.env.DB;
  const convo = await loadVisibleConversation(db, auth, c.req.param("id"));
  if (!convo) return c.json({ error: "Conversation not found" }, 404);
  try {
    await assertWithinLimit(db, auth.companyId, auth.plan, "aiDraftsPerMonth");
    const draft = await draftReply(c.env, auth.companyId, convo.id);
    await incrementUsage(db, auth.companyId, "aiDraftsPerMonth");
    return c.json({ draft });
  } catch (e) {
    if (e instanceof LimitError) return c.json({ error: e.message }, 402);
    if (e instanceof AiUnavailable) return c.json({ error: e.message }, 503);
    throw e;
  }
});

/** AI: summarize the chat, score the lead and suggest the next step (saved on the client). */
inboxRoutes.post("/conversations/:id/ai/summary", async (c) => {
  const auth = c.get("auth");
  const db = c.env.DB;
  const convo = await loadVisibleConversation(db, auth, c.req.param("id"));
  if (!convo) return c.json({ error: "Conversation not found" }, 404);
  try {
    await assertWithinLimit(db, auth.companyId, auth.plan, "aiDraftsPerMonth");
    const insight = await summarize(c.env, auth.companyId, convo.id);
    await incrementUsage(db, auth.companyId, "aiDraftsPerMonth");
    return c.json({ insight });
  } catch (e) {
    if (e instanceof LimitError) return c.json({ error: e.message }, 402);
    if (e instanceof AiUnavailable) return c.json({ error: e.message }, 503);
    throw e;
  }
});

/** Internal note visible only to the team. */
inboxRoutes.post("/conversations/:id/notes", async (c) => {
  const body = await parseBody(c, z.object({ body: z.string().trim().min(1).max(4000) }));
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const convo = await loadVisibleConversation(c.env.DB, auth, c.req.param("id"));
  if (!convo) return c.json({ error: "Conversation not found" }, 404);
  const id = newId("msg");
  await c.env.DB
    .prepare("INSERT INTO messages (id, company_id, conversation_id, direction, channel, body, status, author_user_id) VALUES (?, ?, ?, 'note', 'internal', ?, 'sent', ?)")
    .bind(id, auth.companyId, convo.id, body.data.body, auth.userId)
    .run();
  return c.json({ id }, 201);
});

const assignSchema = z.object({
  userId: z.string().nullable().optional(),
  departmentId: z.string().optional(),
  status: z.enum(["open", "snoozed", "closed"]).optional(),
});

/** Assign a chat to a person or move it to another department (managers, admins, department leads). */
inboxRoutes.post("/conversations/:id/assign", async (c) => {
  const body = await parseBody(c, assignSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  const convo = await loadVisibleConversation(db, auth, c.req.param("id"));
  if (!convo) return c.json({ error: "Conversation not found" }, 404);
  const onlyClaimingOrStatus = body.data.departmentId === undefined && (body.data.userId === undefined || body.data.userId === auth.userId);
  if (!onlyClaimingOrStatus && !canReassign(auth, convo)) return c.json({ error: "Only managers or the department lead can reassign this chat" }, 403);
  if (onlyClaimingOrStatus && !can(auth.role, "messages.send")) return c.json({ error: "Viewers cannot claim or close chats" }, 403);
  if (body.data.userId) {
    const member = await db.prepare("SELECT 1 FROM memberships WHERE company_id = ? AND user_id = ? AND is_active = 1").bind(auth.companyId, body.data.userId).first();
    if (!member) return c.json({ error: "That person is not on the team" }, 400);
  }
  if (body.data.departmentId) {
    const dept = await db.prepare("SELECT 1 FROM departments WHERE id = ? AND company_id = ?").bind(body.data.departmentId, auth.companyId).first();
    if (!dept) return c.json({ error: "Department not found" }, 400);
  }
  // Moving a chat to another department releases it from someone who is not in that department.
  let release = false;
  if (body.data.departmentId && body.data.userId === undefined && convo.assigned_user_id) {
    release = !(await db.prepare("SELECT 1 FROM department_members WHERE department_id = ? AND user_id = ? AND company_id = ?").bind(body.data.departmentId, convo.assigned_user_id, auth.companyId).first());
  }
  if (release) body.data.userId = null;
  await db
    .prepare(
      `UPDATE conversations SET assigned_user_id = CASE WHEN ? THEN ? ELSE assigned_user_id END,
              department_id = COALESCE(?, department_id), status = COALESCE(?, status) WHERE id = ? AND company_id = ?`,
    )
    .bind(body.data.userId !== undefined ? 1 : 0, body.data.userId ?? null, body.data.departmentId ?? null, body.data.status ?? null, convo.id, auth.companyId)
    .run();
  await audit(db, { companyId: auth.companyId, userId: auth.userId, action: "conversation.assigned", target: convo.id, detail: body.data });
  return c.json({ ok: true });
});

/**
 * Demo helper until WhatsApp and SMS webhooks are live: admins can inject an inbound
 * message to see routing, departments and the inbox working end to end.
 */
inboxRoutes.post("/simulate-inbound", requireCapability("channels.manage"), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      phone: z.string().regex(/^\+[1-9]\d{6,14}$/),
      name: z.string().max(120).optional(),
      text: z.string().min(1).max(4096),
      channel: z.enum(["whatsapp", "sms"]).default("whatsapp"),
    }),
  );
  if (!body.ok) return body.res;
  const companyId = c.get("auth").companyId;
  const result = await recordInbound(c.env.DB, companyId, body.data);
  await background(c, afterInbound(c.env, companyId, result, body.data.text));
  return c.json(result, 201);
});
