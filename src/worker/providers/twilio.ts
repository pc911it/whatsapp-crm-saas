import { timingSafeEqual } from "../lib/crypto.ts";
import { b64, hmac, retryableHttp, type DeliveryStatus, type SendResult } from "./types.ts";

/** Twilio SMS. Each company connects its own Twilio account (Account SID + Auth Token) and number. */
export interface TwilioSecrets {
  accountSid: string;
  authToken: string;
}

const auth = (s: TwilioSecrets) => `Basic ${btoa(`${s.accountSid}:${s.authToken}`)}`;

export async function sendTwilio(s: TwilioSecrets, from: string, to: string, body: string, statusCallback: string): Promise<SendResult> {
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${s.accountSid}/Messages.json`, {
      method: "POST",
      headers: { authorization: auth(s), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: from, To: to, Body: body, StatusCallback: statusCallback }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (res.ok && data.sid) return { ok: true, externalId: data.sid };
    return { ok: false, error: data.message ?? `Twilio error ${res.status}`, retryable: retryableHttp(res.status) };
  } catch (e) {
    return { ok: false, error: `Network error: ${(e as Error).message}`, retryable: true };
  }
}

/**
 * Check the number belongs to the account and point its incoming-message webhook at us,
 * so the admin does not need to touch the Twilio console.
 */
export async function configureTwilioNumber(s: TwilioSecrets, phone: string, smsUrl: string): Promise<{ sid: string }> {
  const list = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${s.accountSid}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(phone)}`, {
    headers: { authorization: auth(s) },
  });
  const data: any = await list.json().catch(() => ({}));
  if (list.status === 401) throw new Error("Twilio rejected the Account SID or Auth Token");
  const num = data.incoming_phone_numbers?.[0];
  if (!num) throw new Error("That number is not in this Twilio account");
  const upd = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${s.accountSid}/IncomingPhoneNumbers/${num.sid}.json`, {
    method: "POST",
    headers: { authorization: auth(s), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ SmsUrl: smsUrl, SmsMethod: "POST" }),
  });
  if (!upd.ok) throw new Error("Could not set the Twilio webhook for this number");
  return { sid: num.sid };
}

/** X-Twilio-Signature = base64(HMAC-SHA1(authToken, url + sorted params concatenated)). */
export async function verifyTwilioSignature(authToken: string, url: string, params: Record<string, string>, header: string | undefined): Promise<boolean> {
  if (!header) return false;
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return timingSafeEqual(b64(await hmac("SHA-1", authToken, data)), header);
}

export function twilioStatus(s: string): DeliveryStatus | null {
  if (s === "sent") return "sent";
  if (s === "delivered") return "delivered";
  if (s === "read") return "read";
  if (s === "failed" || s === "undelivered") return "failed";
  return null;
}
