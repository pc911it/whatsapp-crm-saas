import { Hono } from "hono";
import { z } from "zod";
import { audit } from "../lib/audit.ts";
import { requireCapability } from "../lib/auth.ts";
import { chooseChannel, whatsappWindowHoursLeft } from "../lib/channels.ts";
import { parseBody } from "../lib/http.ts";
import { newId, nowIso } from "../lib/ids.ts";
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
function visibility(auth: AuthContext): { sql: string; args: unknown[] } {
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
  const rows = await c.env.DB
    .prepare(
      `SELECT cv.*, ct.full_name AS contact_name, ct.phone_e164, ct.preferred_channel, ct.last_inbound_at, ct.contact_type,
              d.name AS department_name, d.color AS department_color, u.full_name AS assigned_name
         FROM conversations cv
         JOIN contacts ct ON ct.id = cv.contact_id AND ct.company_id = cv.company_id
         LEFT JOIN departments d ON d.id = cv.department_id
         LEFT JOIN users u ON u.id = cv.assigned_user_id
        WHERE cv.company_id = ?${v.sql}
          AND (? = '' OR cv.department_id = ?)
          AND (? = 'all' OR cv.status = ?)
          AND (? = 0 OR cv.assigned_user_id = ?)
        ORDER BY cv.last_message_at DESC LIMIT 200`,
    )
    .bind(auth.companyId, ...v.args, dept, dept, status, status, mine ? 1 : 0, auth.userId)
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
 * SMS, otherwise tells the agent a WhatsApp template is required. Messages are queued
 * here; the provider senders deliver them once numbers are connected.
 */
inboxRoutes.post("/conversations/:id/messages", requireCapability("messages.send"), async (c) => {
  const body = await parseBody(c, sendSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  const convo = await loadVisibleConversation(db, auth, c.req.param("id"));
  if (!convo) return c.json({ error: "Conversation not found" }, 404);
  const [contact, channels] = await Promise.all([
    db
      .prepare("SELECT preferred_channel, whatsapp_opt_in, sms_opt_in, last_inbound_at FROM contacts WHERE id = ? AND company_id = ?")
      .bind(convo.contact_id, auth.companyId)
      .first<{ preferred_channel: string; whatsapp_opt_in: number; sms_opt_in: number; last_inbound_at: string | null }>(),
    db.prepare("SELECT kind FROM channels WHERE company_id = ? AND status IN ('active', 'pending')").bind(auth.companyId).all<{ kind: string }>(),
  ]);
  if (!contact) return c.json({ error: "Contact not found" }, 404);
  const choice = chooseChannel({
    preferred: contact.preferred_channel === "sms" ? "sms" : "whatsapp",
    requested: body.data.channel,
    whatsappOptIn: !!contact.whatsapp_opt_in,
    smsOptIn: !!contact.sms_opt_in,
    hasWhatsappChannel: channels.results.some((r) => r.kind === "whatsapp"),
    hasSmsChannel: channels.results.some((r) => r.kind === "sms"),
    lastInboundAt: contact.last_inbound_at,
  });
  if (choice.channel === null) return c.json({ error: choice.reason }, 409);
  if (choice.channel === "whatsapp" && choice.mode === "template_required") {
    return c.json({ error: "The 24-hour WhatsApp window is closed. Send an approved template or switch to SMS.", templateRequired: true }, 409);
  }
  const id = newId("msg");
  const now = nowIso();
  await db.batch([
    db
      .prepare(
        `INSERT INTO messages (id, company_id, conversation_id, direction, channel, body, status, author_user_id, ai_generated, created_at)
         VALUES (?, ?, ?, 'outbound', ?, ?, 'queued', ?, ?, ?)`,
      )
      .bind(id, auth.companyId, convo.id, choice.channel, body.data.body, auth.userId, body.data.aiGenerated ? 1 : 0, now),
    db
      .prepare(
        `UPDATE conversations SET last_message_at = ?, last_message_preview = ?,
                assigned_user_id = COALESCE(assigned_user_id, ?) WHERE id = ? AND company_id = ?`,
      )
      .bind(now, body.data.body.slice(0, 140), auth.userId, convo.id, auth.companyId),
  ]);
  return c.json({ id, channel: choice.channel, status: "queued" }, 201);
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
  const result = await recordInbound(c.env.DB, c.get("auth").companyId, body.data);
  return c.json(result, 201);
});
