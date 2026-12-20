import { retryableHttp, type DeliveryStatus, type SendResult } from "./types.ts";

/** Telnyx SMS. Each company connects its own Telnyx API key, public key and number. */
export interface TelnyxSecrets {
  apiKey: string;
  /** The account's webhook public key (Mission Control, Keys & Credentials), base64. */
  publicKey: string;
  messagingProfileId?: string;
}

export async function sendTelnyx(s: TelnyxSecrets, from: string, to: string, text: string, webhookUrl: string): Promise<SendResult> {
  try {
    const res = await fetch("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${s.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to, text, webhook_url: webhookUrl, ...(s.messagingProfileId ? { messaging_profile_id: s.messagingProfileId } : {}) }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (res.ok && data.data?.id) return { ok: true, externalId: data.data.id };
    return { ok: false, error: data.errors?.[0]?.detail ?? data.errors?.[0]?.title ?? `Telnyx error ${res.status}`, retryable: retryableHttp(res.status) };
  } catch (e) {
    return { ok: false, error: `Network error: ${(e as Error).message}`, retryable: true };
  }
}

/** Check the API key works and the number is on the account. */
export async function checkTelnyxNumber(s: TelnyxSecrets, phone: string): Promise<void> {
  const res = await fetch(`https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=${encodeURIComponent(phone)}`, {
    headers: { authorization: `Bearer ${s.apiKey}` },
  });
  if (res.status === 401) throw new Error("Telnyx rejected the API key");
  const data: any = await res.json().catch(() => ({}));
  if (!data.data?.length) throw new Error("That number is not in this Telnyx account");
}

/** Telnyx signs `${timestamp}|${rawBody}` with Ed25519; reject anything older than 5 minutes. */
export async function verifyTelnyxSignature(publicKeyB64: string, rawBody: string, signatureB64: string | undefined, timestamp: string | undefined, nowSec = Date.now() / 1000): Promise<boolean> {
  if (!signatureB64 || !timestamp || !publicKeyB64) return false;
  if (Math.abs(nowSec - Number(timestamp)) > 300) return false;
  try {
    const raw = Uint8Array.from(atob(publicKeyB64), (ch) => ch.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
    const sig = Uint8Array.from(atob(signatureB64), (ch) => ch.charCodeAt(0));
    return await crypto.subtle.verify({ name: "Ed25519" }, key, sig, new TextEncoder().encode(`${timestamp}|${rawBody}`));
  } catch {
    return false;
  }
}

export function telnyxStatus(s: string): DeliveryStatus | null {
  if (s === "sent") return "sent";
  if (s === "delivered") return "delivered";
  if (s === "sending_failed" || s === "delivery_failed" || s === "delivery_unconfirmed") return "failed";
  return null;
}
