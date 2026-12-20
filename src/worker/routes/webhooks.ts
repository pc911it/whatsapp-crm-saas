import { Hono } from "hono";
import { afterInbound } from "../lib/automations.ts";
import { timingSafeEqual } from "../lib/crypto.ts";
import { recordInbound } from "../lib/inbound.ts";
import { applyStatus, background } from "../lib/outbound.ts";
import { decryptSecrets } from "../lib/secrets.ts";
import { parseMetaWebhook, verifyMetaSignature } from "../providers/meta.ts";
import { telnyxStatus, verifyTelnyxSignature } from "../providers/telnyx.ts";
import { twilioStatus, verifyTwilioSignature } from "../providers/twilio.ts";
import type { AppEnv, Env } from "../types.ts";

/**
 * Provider webhooks. Each one checks the provider's signature before touching data, and
 * resolves the company from the receiving number, never from anything the sender controls.
 */
export const webhookRoutes = new Hono<AppEnv>();

interface ChannelRow {
  id: string;
  company_id: string;
  kind: "whatsapp" | "sms";
  provider: string;
  status: string;
  secrets_encrypted: string;
}

/* ---------------- Meta WhatsApp Cloud API ---------------- */

webhookRoutes.get("/meta", (c) => {
  const mode = c.req.query("hub.mode");
  const token = c.req.query("hub.verify_token") ?? "";
  const expected = c.env.META_WEBHOOK_VERIFY_TOKEN ?? "";
  if (mode === "subscribe" && expected && timingSafeEqual(token, expected)) return c.text(c.req.query("hub.challenge") ?? "");
  return c.text("Forbidden", 403);
});

webhookRoutes.post("/meta", async (c) => {
  const raw = await c.req.text();
  if (!(await verifyMetaSignature(c.env.META_APP_SECRET, raw, c.req.header("x-hub-signature-256")))) return c.text("Bad signature", 401);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return c.text("Bad JSON", 400);
  }
  const { inbound, statuses, templateUpdates } = parseMetaWebhook(body);
  const db = c.env.DB;
  const channelCache = new Map<string, ChannelRow | null>();
  const channelFor = async (phoneNumberId: string) => {
    if (!channelCache.has(phoneNumberId)) {
      channelCache.set(
        phoneNumberId,
        await db.prepare("SELECT * FROM channels WHERE kind = 'whatsapp' AND external_id = ? AND status = 'active'").bind(phoneNumberId).first<ChannelRow>(),
      );
    }
    return channelCache.get(phoneNumberId) ?? null;
  };

  for (const m of inbound) {
    const ch = await channelFor(m.to);
    if (!ch) continue;
    const r = await recordInbound(db, ch.company_id, { phone: m.from, name: m.name, text: m.text, channel: "whatsapp", externalId: m.externalId, channelId: ch.id, media: m.media });
    await background(c, afterInbound(c.env, ch.company_id, r, m.text));
  }
  for (const s of statuses) {
    const ch = await channelFor(s.phoneNumberId);
    if (ch) await applyStatus(db, ch.id, s.externalId, s.status, s.error);
  }
  for (const t of templateUpdates) {
    if (!t.id) continue;
    await db.prepare("UPDATE wa_templates SET status = ?, rejected_reason = ?, updated_at = datetime('now') WHERE external_id = ?").bind(t.status, t.reason, t.id).run();
  }
  return c.json({ ok: true });
});

/* ---------------- Twilio SMS ---------------- */

async function loadSmsChannel(env: Env, id: string, provider: string): Promise<{ ch: ChannelRow; secrets: Record<string, string> } | null> {
  const ch = await env.DB.prepare("SELECT * FROM channels WHERE id = ? AND kind = 'sms' AND provider = ?").bind(id, provider).first<ChannelRow>();
  if (!ch) return null;
  return { ch, secrets: await decryptSecrets(env.ENCRYPTION_KEY, ch.secrets_encrypted) };
}

const twiml = () => new Response("<Response></Response>", { headers: { "content-type": "text/xml" } });

webhookRoutes.post("/twilio/:channelId", async (c) => {
  const loaded = await loadSmsChannel(c.env, c.req.param("channelId"), "twilio");
  if (!loaded) return c.text("Unknown number", 404);
  const params = Object.fromEntries(new URLSearchParams(await c.req.text())) as Record<string, string>;
  if (!(await verifyTwilioSignature(loaded.secrets.authToken ?? "", c.req.url, params, c.req.header("x-twilio-signature")))) return c.text("Bad signature", 401);
  if (loaded.ch.status !== "active") return twiml();
  const media = Number(params.NumMedia ?? 0) > 0 ? { url: params.MediaUrl0, mimeType: params.MediaContentType0, kind: "image" } : undefined;
  const text = params.Body || (media ? "[photo]" : "");
  const r = await recordInbound(c.env.DB, loaded.ch.company_id, { phone: params.From ?? "", text, channel: "sms", externalId: params.MessageSid, channelId: loaded.ch.id, media });
  await background(c, afterInbound(c.env, loaded.ch.company_id, r, text));
  return twiml();
});

webhookRoutes.post("/twilio/:channelId/status", async (c) => {
  const loaded = await loadSmsChannel(c.env, c.req.param("channelId"), "twilio");
  if (!loaded) return c.text("Unknown number", 404);
  const params = Object.fromEntries(new URLSearchParams(await c.req.text())) as Record<string, string>;
  if (!(await verifyTwilioSignature(loaded.secrets.authToken ?? "", c.req.url, params, c.req.header("x-twilio-signature")))) return c.text("Bad signature", 401);
  const status = twilioStatus(params.MessageStatus ?? "");
  if (status && params.MessageSid) await applyStatus(c.env.DB, loaded.ch.id, params.MessageSid, status, params.ErrorMessage || (params.ErrorCode ? `Twilio error ${params.ErrorCode}` : undefined));
  return c.body(null, 204);
});

/* ---------------- Telnyx SMS ---------------- */

webhookRoutes.post("/telnyx/:channelId", async (c) => {
  const loaded = await loadSmsChannel(c.env, c.req.param("channelId"), "telnyx");
  if (!loaded) return c.text("Unknown number", 404);
  const raw = await c.req.text();
  const ok = await verifyTelnyxSignature(loaded.secrets.publicKey ?? "", raw, c.req.header("telnyx-signature-ed25519"), c.req.header("telnyx-timestamp"));
  if (!ok) return c.text("Bad signature", 401);
  const event = JSON.parse(raw)?.data ?? {};
  const p = event.payload ?? {};
  if (event.event_type === "message.received" && loaded.ch.status === "active") {
    const media = p.media?.[0] ? { url: p.media[0].url, mimeType: p.media[0].content_type, kind: "image" } : undefined;
    const text = p.text || (media ? "[photo]" : "");
    const r = await recordInbound(c.env.DB, loaded.ch.company_id, { phone: p.from?.phone_number ?? "", text, channel: "sms", externalId: p.id, channelId: loaded.ch.id, media });
    await background(c, afterInbound(c.env, loaded.ch.company_id, r, text));
  } else if (event.event_type === "message.sent" || event.event_type === "message.finalized") {
    const status = telnyxStatus(p.to?.[0]?.status ?? "");
    if (status && p.id) await applyStatus(c.env.DB, loaded.ch.id, p.id, status, p.errors?.[0]?.detail);
  }
  return c.json({ ok: true });
});
