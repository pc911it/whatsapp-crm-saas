import { sendWhatsApp } from "../providers/meta.ts";
import { sendTelnyx, type TelnyxSecrets } from "../providers/telnyx.ts";
import { sendTwilio, type TwilioSecrets } from "../providers/twilio.ts";
import type { OutboundPayload, SendResult } from "../providers/types.ts";
import type { Env } from "../types.ts";
import { json } from "./http.ts";
import { newId, nowIso } from "./ids.ts";
import { decryptSecrets } from "./secrets.ts";

export const MAX_ATTEMPTS = 5;
/** Minutes to wait before retry n (1-based). */
const BACKOFF_MINUTES = [1, 5, 15, 60];

export interface QueueInput {
  companyId: string;
  conversationId: string;
  channel: "whatsapp" | "sms";
  payload: OutboundPayload;
  authorUserId: string | null;
  aiGenerated?: boolean;
}

/** Store an outbound message as queued and bump the conversation. Delivery happens in deliverMessage. */
export async function queueOutbound(db: D1Database, input: QueueInput): Promise<string> {
  const id = newId("msg");
  const now = nowIso();
  const body = input.payload.body;
  await db.batch([
    db
      .prepare(
        `INSERT INTO messages (id, company_id, conversation_id, direction, channel, body, kind, payload_json, status, author_user_id, ai_generated, created_at)
         VALUES (?, ?, ?, 'outbound', ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .bind(id, input.companyId, input.conversationId, input.channel, body, input.payload.type, JSON.stringify(input.payload), input.authorUserId, input.aiGenerated ? 1 : 0, now),
    db
      .prepare(
        `UPDATE conversations SET last_message_at = ?, last_message_preview = ?, waiting_since = NULL,
                first_response_at = COALESCE(first_response_at, CASE WHEN ? IS NOT NULL THEN ? END),
                assigned_user_id = COALESCE(assigned_user_id, ?)
          WHERE id = ? AND company_id = ?`,
      )
      .bind(now, body.slice(0, 140), input.authorUserId, now, input.authorUserId, input.conversationId, input.companyId),
  ]);
  return id;
}

interface MessageRow {
  id: string;
  company_id: string;
  conversation_id: string;
  channel: "whatsapp" | "sms";
  body: string;
  kind: string;
  payload_json: string;
  status: string;
  attempts: number;
  channel_id: string | null;
  phone_e164: string;
  opted_out_at: string | null;
  convo_channel_id: string | null;
}

interface ChannelRow {
  id: string;
  kind: string;
  provider: string;
  display_number: string;
  external_id: string;
  status: string;
  secrets_encrypted: string;
}

/** Pick the number to send from: the one the client last wrote to, else the company's first active number of that kind. */
async function pickChannel(db: D1Database, m: MessageRow): Promise<ChannelRow | null> {
  const preferred = m.channel_id ?? m.convo_channel_id;
  if (preferred) {
    const ch = await db
      .prepare("SELECT * FROM channels WHERE id = ? AND company_id = ? AND kind = ? AND status = 'active'")
      .bind(preferred, m.company_id, m.channel)
      .first<ChannelRow>();
    if (ch) return ch;
  }
  return db
    .prepare("SELECT * FROM channels WHERE company_id = ? AND kind = ? AND status = 'active' ORDER BY created_at LIMIT 1")
    .bind(m.company_id, m.channel)
    .first<ChannelRow>();
}

export async function sendVia(env: Env, ch: ChannelRow, to: string, payload: OutboundPayload): Promise<SendResult> {
  const secrets = await decryptSecrets(env.ENCRYPTION_KEY, ch.secrets_encrypted);
  const origin = env.PUBLIC_ORIGIN.replace(/\/$/, "");
  if (ch.provider === "meta") return sendWhatsApp(env, secrets.token ?? "", ch.external_id, to, payload);
  if (ch.provider === "twilio") return sendTwilio(secrets as unknown as TwilioSecrets, ch.display_number, to, payload.body, `${origin}/webhooks/twilio/${ch.id}/status`);
  if (ch.provider === "telnyx") return sendTelnyx(secrets as unknown as TelnyxSecrets, ch.display_number, to, payload.body, `${origin}/webhooks/telnyx/${ch.id}`);
  return { ok: false, error: `Unknown provider ${ch.provider}`, retryable: false };
}

/**
 * Send one queued message through the company's own WhatsApp or SMS number. Retryable
 * failures go back in the queue with backoff; the cron in index.ts picks them up.
 */
export async function deliverMessage(env: Env, messageId: string): Promise<{ status: string; error?: string }> {
  const db = env.DB;
  const m = await db
    .prepare(
      `SELECT m.id, m.company_id, m.conversation_id, m.channel, m.body, m.kind, m.payload_json, m.status, m.attempts, m.channel_id,
              ct.phone_e164, ct.opted_out_at, cv.channel_id AS convo_channel_id
         FROM messages m
         JOIN conversations cv ON cv.id = m.conversation_id AND cv.company_id = m.company_id
         JOIN contacts ct ON ct.id = cv.contact_id AND ct.company_id = m.company_id
        WHERE m.id = ? AND m.direction = 'outbound'`,
    )
    .bind(messageId)
    .first<MessageRow>();
  if (!m || m.status !== "queued") return { status: m?.status ?? "missing" };

  const fail = async (error: string) => {
    await db.prepare("UPDATE messages SET status = 'failed', error = ?, attempts = attempts + 1 WHERE id = ?").bind(error.slice(0, 500), m.id).run();
    return { status: "failed", error };
  };
  if (m.opted_out_at) return fail("The client opted out of messages (STOP)");
  if (!m.phone_e164) return fail("The client has no phone number");
  const ch = await pickChannel(db, m);
  if (!ch) return { status: "queued", error: "No connected number yet" };

  const payload: OutboundPayload = m.kind === "template" ? json(m.payload_json) : { type: "text", body: m.body };
  let result: SendResult;
  try {
    result = await sendVia(env, ch, m.phone_e164, payload);
  } catch (e) {
    result = { ok: false, error: (e as Error).message, retryable: false };
  }
  const now = nowIso();
  if (result.ok) {
    await db
      .prepare("UPDATE messages SET status = 'sent', external_id = ?, channel_id = ?, sent_at = ?, attempts = attempts + 1, error = '' WHERE id = ?")
      .bind(result.externalId, ch.id, now, m.id)
      .run();
    return { status: "sent" };
  }
  const attempts = m.attempts + 1;
  await db.prepare("UPDATE channels SET last_error = ?, updated_at = ? WHERE id = ?").bind(result.error.slice(0, 300), now, ch.id).run();
  if (result.retryable && attempts < MAX_ATTEMPTS) {
    const wait = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]!;
    await db
      .prepare("UPDATE messages SET attempts = ?, error = ?, channel_id = ?, next_attempt_at = ? WHERE id = ?")
      .bind(attempts, result.error.slice(0, 500), ch.id, nowIso(new Date(Date.now() + wait * 60_000)), m.id)
      .run();
    return { status: "queued", error: result.error };
  }
  await db.prepare("UPDATE messages SET status = 'failed', error = ?, attempts = ?, channel_id = ? WHERE id = ?").bind(result.error.slice(0, 500), attempts, ch.id, m.id).run();
  return { status: "failed", error: result.error };
}

/** Retry queued messages whose backoff has passed (run by the cron every minute). */
export async function drainQueue(env: Env, limit = 50): Promise<number> {
  const rows = await env.DB
    .prepare(
      `SELECT m.id FROM messages m JOIN channels ch ON ch.company_id = m.company_id AND ch.kind = m.channel AND ch.status = 'active'
        WHERE m.status = 'queued' AND m.direction = 'outbound' AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)
        GROUP BY m.id ORDER BY m.created_at LIMIT ?`,
    )
    .bind(nowIso(), limit)
    .all<{ id: string }>();
  for (const r of rows.results) await deliverMessage(env, r.id);
  return rows.results.length;
}

/** Apply a provider delivery receipt. Statuses only move forward (sent, delivered, read), or to failed. */
export async function applyStatus(db: D1Database, channelId: string, externalId: string, status: "sent" | "delivered" | "read" | "failed", error?: string): Promise<void> {
  const now = nowIso();
  if (status === "failed") {
    await db.prepare("UPDATE messages SET status = 'failed', error = ? WHERE external_id = ? AND channel_id = ? AND direction = 'outbound'").bind((error ?? "Delivery failed").slice(0, 500), externalId, channelId).run();
    return;
  }
  const rank = { queued: 0, sent: 1, delivered: 2, read: 3 } as const;
  const col = status === "delivered" ? "delivered_at" : status === "read" ? "read_at" : "sent_at";
  await db
    .prepare(
      `UPDATE messages SET status = ?, ${col} = COALESCE(${col}, ?)
        WHERE external_id = ? AND channel_id = ? AND direction = 'outbound'
          AND (CASE status WHEN 'queued' THEN 0 WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 9 END) < ?`,
    )
    .bind(status, now, externalId, channelId, rank[status])
    .run();
}

/**
 * Run work after the response when the platform allows it (Workers waitUntil), otherwise
 * inline (tests and local scripts).
 */
export async function background(c: { executionCtx?: ExecutionContext } | { executionCtx: unknown }, work: Promise<unknown>): Promise<void> {
  let ctx: ExecutionContext | undefined;
  try {
    ctx = (c as { executionCtx: ExecutionContext }).executionCtx;
  } catch {
    ctx = undefined;
  }
  if (ctx?.waitUntil) ctx.waitUntil(work.catch((e) => console.error("background task failed", e)));
  else await work;
}
