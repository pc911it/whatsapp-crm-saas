import { vi } from "vitest";
import { app } from "../../src/worker/index.ts";
import type { Env } from "../../src/worker/types.ts";
import { createTestDb } from "./d1.ts";

export const TEST_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

export function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: createTestDb(),
    APP_NAME: "ClientLine",
    PUBLIC_ORIGIN: "http://localhost:5173",
    ENCRYPTION_KEY: TEST_KEY,
    META_APP_ID: "1234",
    META_APP_SECRET: "meta-secret",
    META_CONFIG_ID: "cfg",
    META_WEBHOOK_VERIFY_TOKEN: "verify-me",
    ...overrides,
  };
}

export function api(env: Env) {
  return async (method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json", ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const res = await app.request(path, { method, headers, body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)) }, env);
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data };
  };
}

export async function signup(call: ReturnType<typeof api>, industry: string, email: string, companyName = `${industry} co`) {
  const res = await call("POST", "/api/auth/signup", {
    body: { companyName, industry, fullName: "Owner Person", email, password: "correct-horse-42" },
  });
  if (res.status !== 201) throw new Error(`signup failed: ${JSON.stringify(res.data)}`);
  return res.data as { companyId: string; userId: string; token: string };
}

/** Fake provider APIs (Meta Graph, Twilio, Telnyx, Stripe). Records every call. */
export function mockProviders() {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  let seq = 0;
  const handler = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const raw = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
    let body: any = raw;
    try {
      body = JSON.parse(raw);
    } catch {
      body = Object.fromEntries(new URLSearchParams(raw));
    }
    calls.push({ url, method, body });
    const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (url.includes("/oauth/access_token")) return ok({ access_token: "biz-token-xyz" });
    if (url.includes("/subscribed_apps") || url.endsWith("/register")) return ok({ success: true });
    if (url.includes("graph.facebook.com") && url.includes("fields=display_phone_number")) return ok({ display_phone_number: "+1 305-555-0000", verified_name: "Vista Homes", quality_rating: "GREEN" });
    if (url.includes("/message_templates") && method === "POST") return ok({ id: `tpl${++seq}`, status: "PENDING" });
    if (url.includes("/message_templates")) return ok({ data: [{ id: "tpl1", name: "new_lead_welcome", language: "en", status: "APPROVED", category: "UTILITY", components: [{ type: "BODY", text: "Hi {{1}}, thanks for reaching out to {{2}}! What area and budget are you looking at?" }] }] });
    if (url.includes("graph.facebook.com") && url.endsWith("/messages")) {
      if (body?.to === "19999999999") return ok({ error: { message: "Temporarily unavailable", code: 2 } }, 503);
      return ok({ messages: [{ id: `wamid.${++seq}` }] });
    }
    if (url.includes("IncomingPhoneNumbers.json?")) return ok({ incoming_phone_numbers: [{ sid: "PN123" }] });
    if (url.includes("IncomingPhoneNumbers/")) return ok({ sid: "PN123" });
    if (url.includes("api.twilio.com") && url.endsWith("/Messages.json")) return ok({ sid: `SM${++seq}` }, 201);
    if (url.includes("api.telnyx.com/v2/phone_numbers")) return ok({ data: [{ id: "n1" }] });
    if (url.includes("api.telnyx.com/v2/messages")) return ok({ data: { id: `tx-${++seq}` } });
    if (url.includes("api.stripe.com/v1/checkout/sessions")) return ok({ id: "cs_1", url: "https://checkout.stripe.com/c/cs_1" });
    if (url.includes("api.stripe.com/v1/billing_portal/sessions")) return ok({ url: "https://billing.stripe.com/p/1" });
    return ok({ error: { message: `unmocked ${url}` } }, 404);
  };
  const spy = vi.fn(handler);
  vi.stubGlobal("fetch", spy);
  return { calls, restore: () => vi.unstubAllGlobals() };
}

/** Run Embedded Signup for a company against the fake Meta API. */
export async function connectWhatsApp(call: ReturnType<typeof api>, token: string, phoneNumberId = "555000111") {
  return call("POST", "/api/channels/whatsapp/embedded-signup", {
    token,
    body: { code: "code-from-meta-popup", wabaId: "998877", phoneNumberId, businessId: "4455" },
  });
}
