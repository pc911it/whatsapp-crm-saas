export type OutboundPayload =
  | { type: "text"; body: string }
  | { type: "template"; name: string; language: string; params: string[]; body: string };

export type SendResult = { ok: true; externalId: string } | { ok: false; error: string; retryable: boolean };

/** Delivery status reported by a provider webhook, normalized across Meta, Twilio and Telnyx. */
export type DeliveryStatus = "sent" | "delivered" | "read" | "failed";

export interface InboundEvent {
  /** The provider's id for the receiving number (Meta phone_number_id, or our channel id for SMS). */
  to: string;
  from: string;
  name?: string;
  text: string;
  externalId: string;
  media?: { id?: string; url?: string; mimeType?: string; kind: string };
}

export interface StatusEvent {
  externalId: string;
  status: DeliveryStatus;
  error?: string;
}

export const retryableHttp = (status: number) => status === 429 || status >= 500;

export const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)));

export async function hmac(algo: "SHA-256" | "SHA-1", secret: string, data: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: algo }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
}
