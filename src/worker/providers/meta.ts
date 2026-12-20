import { timingSafeEqual } from "../lib/crypto.ts";
import type { Env } from "../types.ts";
import { hex, hmac, retryableHttp, type InboundEvent, type OutboundPayload, type SendResult, type StatusEvent } from "./types.ts";

/**
 * Meta WhatsApp Cloud API. We are a Tech Provider: each company runs Embedded Signup in a
 * Meta popup, which hands us a short-lived code plus their WhatsApp Business Account (WABA)
 * id and phone number id. We swap the code for a business token that only reaches that
 * company's assets, subscribe our app to their WABA webhooks and register the number.
 */
export const graph = (env: Env) => `https://graph.facebook.com/${env.META_GRAPH_VERSION || "v25.0"}`;

async function call(env: Env, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${graph(env)}/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data: any = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const metaError = (data: any, fallback: string) => data?.error?.error_user_msg || data?.error?.message || fallback;

export async function exchangeCode(env: Env, code: string): Promise<string> {
  if (!env.META_APP_ID || !env.META_APP_SECRET) throw new Error("Meta app is not configured");
  const url = new URL(`${graph(env)}/oauth/access_token`);
  url.searchParams.set("client_id", env.META_APP_ID);
  url.searchParams.set("client_secret", env.META_APP_SECRET);
  url.searchParams.set("code", code);
  const res = await fetch(url);
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(metaError(data, "Meta did not accept the signup code"));
  return data.access_token as string;
}

export async function subscribeApp(env: Env, token: string, wabaId: string): Promise<void> {
  const r = await call(env, token, "POST", `${wabaId}/subscribed_apps`);
  if (r.status >= 400) throw new Error(metaError(r.data, "Could not subscribe to WhatsApp webhooks"));
}

export async function registerNumber(env: Env, token: string, phoneNumberId: string, pin: string): Promise<void> {
  const r = await call(env, token, "POST", `${phoneNumberId}/register`, { messaging_product: "whatsapp", pin });
  // Numbers that are already registered (for example coexistence with the WhatsApp Business app) return an error we can ignore.
  if (r.status >= 400 && !/already registered/i.test(metaError(r.data, ""))) throw new Error(metaError(r.data, "Could not register the phone number"));
}

export async function phoneNumberInfo(env: Env, token: string, phoneNumberId: string): Promise<{ display: string; name: string; quality: string }> {
  const r = await call(env, token, "GET", `${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`);
  if (r.status >= 400) throw new Error(metaError(r.data, "Could not read the phone number"));
  const digits = String(r.data.display_phone_number ?? "").replace(/[^\d]/g, "");
  return { display: digits ? `+${digits}` : "", name: r.data.verified_name ?? "", quality: r.data.quality_rating ?? "" };
}

export async function sendWhatsApp(env: Env, token: string, phoneNumberId: string, to: string, payload: OutboundPayload): Promise<SendResult> {
  const base = { messaging_product: "whatsapp", recipient_type: "individual", to: to.replace(/^\+/, "") };
  const body =
    payload.type === "text"
      ? { ...base, type: "text", text: { body: payload.body, preview_url: true } }
      : {
          ...base,
          type: "template",
          template: {
            name: payload.name,
            language: { code: payload.language },
            components: payload.params.length ? [{ type: "body", parameters: payload.params.map((text) => ({ type: "text", text })) }] : [],
          },
        };
  try {
    const r = await call(env, token, "POST", `${phoneNumberId}/messages`, body);
    const id = r.data?.messages?.[0]?.id;
    if (r.status < 300 && id) return { ok: true, externalId: id };
    const code = r.data?.error?.code;
    return { ok: false, error: metaError(r.data, `WhatsApp error ${r.status}`), retryable: retryableHttp(r.status) || code === 130429 || code === 131048 };
  } catch (e) {
    return { ok: false, error: `Network error: ${(e as Error).message}`, retryable: true };
  }
}

/** Submit a template for Meta approval. Placeholders are {{1}}, {{2}}... */
export async function createTemplate(
  env: Env,
  token: string,
  wabaId: string,
  t: { name: string; language: string; category: string; body: string; examples: string[] },
): Promise<{ id: string; status: string }> {
  const r = await call(env, token, "POST", `${wabaId}/message_templates`, {
    name: t.name,
    language: t.language,
    category: t.category.toUpperCase(),
    components: [{ type: "BODY", text: t.body, ...(t.examples.length ? { example: { body_text: [t.examples] } } : {}) }],
  });
  if (r.status >= 400) throw new Error(metaError(r.data, "Meta rejected the template"));
  return { id: String(r.data.id ?? ""), status: String(r.data.status ?? "PENDING").toLowerCase() };
}

export async function listTemplates(env: Env, token: string, wabaId: string): Promise<Array<{ id: string; name: string; language: string; status: string; category: string; body: string; rejected_reason?: string }>> {
  const r = await call(env, token, "GET", `${wabaId}/message_templates?fields=id,name,language,status,category,components,rejected_reason&limit=200`);
  if (r.status >= 400) throw new Error(metaError(r.data, "Could not load templates from Meta"));
  return (r.data.data ?? []).map((t: any) => ({
    id: String(t.id),
    name: t.name,
    language: t.language,
    status: String(t.status).toLowerCase(),
    category: String(t.category).toLowerCase(),
    body: t.components?.find((c: any) => c.type === "BODY")?.text ?? "",
    rejected_reason: t.rejected_reason,
  }));
}

/** Meta signs every webhook with the app secret: X-Hub-Signature-256: sha256=<hex>. */
export async function verifyMetaSignature(appSecret: string | undefined, rawBody: string, header: string | undefined): Promise<boolean> {
  if (!appSecret || !header?.startsWith("sha256=")) return false;
  return timingSafeEqual(hex(await hmac("SHA-256", appSecret, rawBody)), header.slice(7));
}

/** Flatten a Meta webhook into inbound messages and delivery statuses, keyed by phone_number_id. */
export function parseMetaWebhook(body: any): { inbound: InboundEvent[]; statuses: Array<StatusEvent & { phoneNumberId: string }>; templateUpdates: Array<{ id: string; status: string; reason: string }> } {
  const inbound: InboundEvent[] = [];
  const statuses: Array<StatusEvent & { phoneNumberId: string }> = [];
  const templateUpdates: Array<{ id: string; status: string; reason: string }> = [];
  for (const entry of body?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const v = change.value ?? {};
      if (change.field === "message_template_status_update") {
        templateUpdates.push({ id: String(v.message_template_id ?? ""), status: String(v.event ?? "").toLowerCase(), reason: v.reason ?? "" });
        continue;
      }
      if (change.field !== "messages") continue;
      const phoneNumberId = String(v.metadata?.phone_number_id ?? "");
      const names = new Map<string, string>((v.contacts ?? []).map((ct: any) => [ct.wa_id, ct.profile?.name ?? ""]));
      for (const m of v.messages ?? []) {
        const from = `+${String(m.from).replace(/^\+/, "")}`;
        let text = "";
        let media: InboundEvent["media"];
        switch (m.type) {
          case "text":
            text = m.text?.body ?? "";
            break;
          case "button":
            text = m.button?.text ?? "";
            break;
          case "interactive":
            text = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? "";
            break;
          case "location":
            text = `📍 ${m.location?.name ?? ""} ${m.location?.latitude},${m.location?.longitude}`.trim();
            break;
          case "image":
          case "document":
          case "audio":
          case "video":
          case "sticker": {
            const obj = m[m.type] ?? {};
            media = { id: obj.id, mimeType: obj.mime_type, kind: m.type };
            text = obj.caption ?? obj.filename ?? `[${m.type}]`;
            break;
          }
          default:
            text = `[${m.type}]`;
        }
        inbound.push({ to: phoneNumberId, from, name: names.get(m.from), text, externalId: m.id, media });
      }
      for (const s of v.statuses ?? []) {
        const st = String(s.status);
        if (st !== "sent" && st !== "delivered" && st !== "read" && st !== "failed") continue;
        statuses.push({ phoneNumberId, externalId: s.id, status: st, error: s.errors?.[0]?.title ?? s.errors?.[0]?.message });
      }
    }
  }
  return { inbound, statuses, templateUpdates };
}
