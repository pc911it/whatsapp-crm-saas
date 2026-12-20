import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainQueue } from "../src/worker/lib/outbound.ts";
import { verifyStripeSignature } from "../src/worker/routes/billing.ts";
import { hex, hmac, b64 } from "../src/worker/providers/types.ts";
import { verifyTwilioSignature } from "../src/worker/providers/twilio.ts";
import type { Env } from "../src/worker/types.ts";
import { api, connectWhatsApp, mockProviders, signup, testEnv } from "./helpers/client.ts";

let env: Env;
let call: ReturnType<typeof api>;
let mock: ReturnType<typeof mockProviders>;
let a: Awaited<ReturnType<typeof signup>>;

const fakeAi = (reply = "¡Hola! Con gusto te ayudo. ¿Qué zona y presupuesto tienes en mente?") => ({
  prompts: [] as any[],
  async run(_model: string, input: any) {
    this.prompts.push(input);
    if (String(input.messages[0].content).includes("Respond with JSON")) {
      return { response: '{"summary":"Buyer looking in Doral, $500k budget","leadScore":82,"nextStep":"Book a showing","sentiment":"positive"}' };
    }
    return { response: reply };
  },
});

async function signedMeta(body: unknown, secret = "meta-secret") {
  const raw = JSON.stringify(body);
  return { raw, headers: { "x-hub-signature-256": `sha256=${hex(await hmac("SHA-256", secret, raw))}` } };
}

const metaInbound = (phoneNumberId: string, from: string, text: string, id: string) => ({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: phoneNumberId }, contacts: [{ wa_id: from, profile: { name: "Ana Pérez" } }], messages: [{ from, id, type: "text", text: { body: text } }] } }] }],
});

const metaStatus = (phoneNumberId: string, id: string, status: string) => ({
  entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: phoneNumberId }, statuses: [{ id, status }] } }] }],
});

beforeEach(async () => {
  mock = mockProviders();
  env = testEnv();
  call = api(env);
  a = await signup(call, "realtor", "owner@vista.test", "Vista Homes");
});
afterEach(() => mock.restore());

describe("WhatsApp Embedded Signup", () => {
  it("connects the company's own number, stores the token encrypted and submits templates", async () => {
    const res = await connectWhatsApp(call, a.token);
    expect(res.status).toBe(201);
    expect(res.data.displayNumber).toBe("+13055550000");
    const urls = mock.calls.map((c) => c.url);
    expect(urls.some((u) => u.includes("/oauth/access_token") && u.includes("code=code-from-meta-popup"))).toBe(true);
    expect(urls.some((u) => u.endsWith("/998877/subscribed_apps"))).toBe(true);
    expect(urls.some((u) => u.endsWith("/555000111/register"))).toBe(true);
    expect(mock.calls.filter((c) => c.url.endsWith("/998877/message_templates") && c.method === "POST")).toHaveLength(10);

    const row = await env.DB.prepare("SELECT secrets_encrypted, status FROM channels WHERE id = ?").bind(res.data.id).first<{ secrets_encrypted: string; status: string }>();
    expect(row!.status).toBe("active");
    expect(row!.secrets_encrypted).toMatch(/^v1\./);
    expect(row!.secrets_encrypted).not.toContain("biz-token-xyz");

    const tpl = (await call("GET", "/api/channels/templates", { token: a.token })).data.templates;
    expect(tpl.every((t: any) => t.status === "pending")).toBe(true);

    // The same number cannot be claimed by another company.
    const b = await signup(call, "contractor", "owner@prime.test", "Prime Build");
    expect((await connectWhatsApp(call, b.token)).status).toBe(409);
  });

  it("verifies Meta's webhook subscription handshake", async () => {
    expect((await call("GET", "/webhooks/meta?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42")).data).toBe(42);
    expect((await call("GET", "/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=42")).status).toBe(403);
  });
});

describe("WhatsApp messaging end to end", () => {
  beforeEach(async () => {
    await connectWhatsApp(call, a.token);
  });

  it("routes inbound webhooks to the right company, replies through Meta and tracks delivery ticks", async () => {
    const b = await signup(call, "contractor", "owner@prime.test", "Prime Build");
    const inbound = await signedMeta(metaInbound("555000111", "13055550130", "Hola, busco casa en Doral", "wamid.IN1"));
    expect((await call("POST", "/webhooks/meta", { raw: inbound.raw, headers: inbound.headers })).status).toBe(200);
    // Duplicate delivery from Meta is ignored.
    await call("POST", "/webhooks/meta", { raw: inbound.raw, headers: inbound.headers });

    const convos = (await call("GET", "/api/inbox/conversations", { token: a.token })).data.conversations;
    expect(convos).toHaveLength(1);
    expect(convos[0].contact_name).toBe("Ana Pérez");
    expect((await call("GET", "/api/inbox/conversations", { token: b.token })).data.conversations).toHaveLength(0);

    const sent = await call("POST", `/api/inbox/conversations/${convos[0].id}/messages`, { token: a.token, body: { body: "¡Hola Ana! ¿Cuál es tu presupuesto?" } });
    expect(sent.status).toBe(201);
    expect(sent.data.status).toBe("sent");
    const metaSend = mock.calls.find((c) => c.url.endsWith("/555000111/messages"))!;
    expect(metaSend.body).toMatchObject({ to: "13055550130", type: "text", text: { body: "¡Hola Ana! ¿Cuál es tu presupuesto?" } });

    const msgs = (await call("GET", `/api/inbox/conversations/${convos[0].id}/messages`, { token: a.token })).data.messages;
    const out = msgs.find((m: any) => m.direction === "outbound");
    expect(out.external_id).toMatch(/^wamid\./);

    for (const status of ["delivered", "read", "delivered"]) {
      const s = await signedMeta(metaStatus("555000111", out.external_id, status));
      await call("POST", "/webhooks/meta", { raw: s.raw, headers: s.headers });
    }
    const after = (await call("GET", `/api/inbox/conversations/${convos[0].id}/messages`, { token: a.token })).data.messages.find((m: any) => m.id === out.id);
    expect(after.status).toBe("read"); // never moves backwards
    expect(after.read_at).toBeTruthy();
  });

  it("rejects webhooks without a valid Meta signature", async () => {
    const bad = await signedMeta(metaInbound("555000111", "13055550130", "hi", "wamid.X"), "wrong-secret");
    expect((await call("POST", "/webhooks/meta", { raw: bad.raw, headers: bad.headers })).status).toBe(401);
    expect((await call("GET", "/api/inbox/conversations", { token: a.token })).data.conversations).toHaveLength(0);
  });

  it("requires an approved template after the 24-hour window and sends it as a template", async () => {
    const chat = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550140", name: "Luis Ortega", text: "Hi" } });
    await env.DB.prepare("UPDATE contacts SET last_inbound_at = datetime('now', '-2 days') WHERE id = ?").bind(chat.data.contactId).run();
    const blocked = await call("POST", `/api/inbox/conversations/${chat.data.conversationId}/messages`, { token: a.token, body: { body: "Following up" } });
    expect(blocked.status).toBe(409);
    expect(blocked.data.templateRequired).toBe(true);

    expect((await call("POST", `/api/inbox/conversations/${chat.data.conversationId}/template`, { token: a.token, body: { name: "new_lead_welcome", params: ["Luis", "Vista Homes"] } })).status).toBe(409);
    const sync = await call("POST", "/api/channels/templates/sync", { token: a.token });
    expect(sync.data.synced).toBe(1);
    const sent = await call("POST", `/api/inbox/conversations/${chat.data.conversationId}/template`, { token: a.token, body: { name: "new_lead_welcome", params: ["Luis", "Vista Homes"] } });
    expect(sent.status).toBe(201);
    const payload = mock.calls.filter((c) => c.url.endsWith("/555000111/messages")).at(-1)!.body;
    expect(payload.type).toBe("template");
    expect(payload.template).toMatchObject({ name: "new_lead_welcome", language: { code: "en" } });
    expect(payload.template.components[0].parameters.map((p: any) => p.text)).toEqual(["Luis", "Vista Homes"]);
  });

  it("honors STOP opt-outs", async () => {
    const chat = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550150", text: "STOP" } });
    const res = await call("POST", `/api/inbox/conversations/${chat.data.conversationId}/messages`, { token: a.token, body: { body: "Hello?" } });
    expect(res.status).toBe(409);
    expect(res.data.error).toMatch(/opted out/);
    await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550150", text: "start" } });
    expect((await call("POST", `/api/inbox/conversations/${chat.data.conversationId}/messages`, { token: a.token, body: { body: "Welcome back" } })).status).toBe(201);
  });

  it("retries temporary provider failures with backoff", async () => {
    const chat = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+19999999999", text: "hello" } });
    const res = await call("POST", `/api/inbox/conversations/${chat.data.conversationId}/messages`, { token: a.token, body: { body: "Hi there" } });
    expect(res.data.status).toBe("queued");
    const row = await env.DB.prepare("SELECT attempts, next_attempt_at, error FROM messages WHERE id = ?").bind(res.data.id).first<any>();
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_at).toBeTruthy();
    await env.DB.prepare("UPDATE messages SET next_attempt_at = datetime('now', '-1 minute') WHERE id = ?").bind(res.data.id).run();
    expect(await drainQueue(env)).toBe(1);
    expect((await env.DB.prepare("SELECT attempts FROM messages WHERE id = ?").bind(res.data.id).first<any>()).attempts).toBe(2);
  });
});

describe("SMS", () => {
  it("connects a Twilio number, sets its webhook, and only accepts signed inbound texts", async () => {
    const res = await call("POST", "/api/channels/sms", {
      token: a.token,
      body: { provider: "twilio", phoneNumber: "+13055550900", accountSid: `AC${"a".repeat(32)}`, authToken: "t".repeat(32) },
    });
    expect(res.status).toBe(201);
    const hook = mock.calls.find((c) => c.url.includes("IncomingPhoneNumbers/PN123"))!;
    expect(hook.body.SmsUrl).toBe(`http://localhost:5173/webhooks/twilio/${res.data.id}`);

    const url = `http://localhost/webhooks/twilio/${res.data.id}`;
    const params = { From: "+13055550177", To: "+13055550900", Body: "Need a rental in Brickell", MessageSid: "SM-in-1", NumMedia: "0" };
    const sig = b64(await hmac("SHA-1", "t".repeat(32), url + Object.keys(params).sort().map((k) => k + params[k as keyof typeof params]).join("")));
    expect(await verifyTwilioSignature("t".repeat(32), url, params, sig)).toBe(true);
    const raw = new URLSearchParams(params).toString();
    expect((await call("POST", `/webhooks/twilio/${res.data.id}`, { raw, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": "bad" } })).status).toBe(401);
    const ok = await call("POST", `/webhooks/twilio/${res.data.id}`, { raw, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig } });
    expect(ok.status).toBe(200);

    const convo = (await call("GET", "/api/inbox/conversations", { token: a.token })).data.conversations[0];
    expect(convo.department_name).toBe("Rentals");
    const sent = await call("POST", `/api/inbox/conversations/${convo.id}/messages`, { token: a.token, body: { body: "Sure! What's your budget?" } });
    expect(sent.data).toMatchObject({ channel: "sms", status: "sent" });
    const twilioSend = mock.calls.find((c) => c.url.endsWith("/Messages.json"))!;
    expect(twilioSend.body).toMatchObject({ From: "+13055550900", To: "+13055550177", Body: "Sure! What's your budget?" });
  });

  it("verifies Telnyx Ed25519 signatures", async () => {
    const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pub = b64(await crypto.subtle.exportKey("raw", keys.publicKey));
    const res = await call("POST", "/api/channels/sms", { token: a.token, body: { provider: "telnyx", phoneNumber: "+13055550901", apiKey: "KEY0123456789", publicKey: pub } });
    expect(res.status).toBe(201);
    const raw = JSON.stringify({ data: { event_type: "message.received", payload: { id: "tx-in-1", from: { phone_number: "+13055550188" }, to: [{ phone_number: "+13055550901" }], text: "Quiero vender mi casa" } } });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = b64(await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(`${ts}|${raw}`)));
    expect((await call("POST", `/webhooks/telnyx/${res.data.id}`, { raw, headers: { "telnyx-signature-ed25519": sig, "telnyx-timestamp": String(Number(ts) - 1000) } })).status).toBe(401);
    expect((await call("POST", `/webhooks/telnyx/${res.data.id}`, { raw, headers: { "telnyx-signature-ed25519": sig, "telnyx-timestamp": ts } })).status).toBe(200);
    expect((await call("GET", "/api/inbox/conversations", { token: a.token })).data.conversations).toHaveLength(1);
  });
});

describe("billing", () => {
  const stripeEnv = { STRIPE_SECRET_KEY: "sk_test", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_STARTER: "price_s", STRIPE_PRICE_GROWTH: "price_g", STRIPE_PRICE_PRO: "price_p" };

  async function signedStripe(event: unknown) {
    const raw = JSON.stringify(event);
    const t = Math.floor(Date.now() / 1000);
    return { raw, headers: { "stripe-signature": `t=${t},v1=${hex(await hmac("SHA-256", "whsec_test", `${t}.${raw}`))}` } };
  }

  it("starts Checkout and applies subscription webhooks", async () => {
    Object.assign(env, stripeEnv);
    const checkout = await call("POST", "/api/billing/checkout", { token: a.token, body: { plan: "growth" } });
    expect(checkout.data.url).toContain("checkout.stripe.com");
    const sent = mock.calls.find((c) => c.url.includes("checkout/sessions"))!.body;
    expect(sent["line_items[0][price]"]).toBe("price_g");
    expect(sent["subscription_data[metadata][company_id]"]).toBe(a.companyId);

    const event = { id: "evt_1", type: "customer.subscription.updated", data: { object: { id: "sub_1", customer: "cus_1", status: "active", metadata: { company_id: a.companyId }, items: { data: [{ price: { id: "price_p" }, current_period_end: 1893456000 }] } } } };
    const s = await signedStripe(event);
    expect((await call("POST", "/webhooks/stripe", { raw: s.raw, headers: { "stripe-signature": "t=1,v1=bad" } })).status).toBe(400);
    expect((await call("POST", "/webhooks/stripe", { raw: s.raw, headers: s.headers })).status).toBe(200);
    expect((await call("POST", "/webhooks/stripe", { raw: s.raw, headers: s.headers })).data.duplicate).toBe(true);
    const me = (await call("GET", "/api/auth/me", { token: a.token })).data;
    expect(me.company.plan).toBe("pro");
    expect(me.company.plan_status).toBe("active");
    expect(me.company.current_period_end).toBe("2030-01-01 00:00:00");
  });

  it("makes the company read-only when the trial ends, but keeps billing open", async () => {
    Object.assign(env, stripeEnv);
    await env.DB.prepare("UPDATE companies SET trial_ends_at = datetime('now', '-1 day') WHERE id = ?").bind(a.companyId).run();
    expect((await call("GET", "/api/contacts", { token: a.token })).status).toBe(200);
    const blocked = await call("POST", "/api/contacts", { token: a.token, body: { contactType: "buyer", fullName: "New Lead" } });
    expect(blocked.status).toBe(402);
    expect(blocked.data.billingRequired).toBe(true);
    expect((await call("POST", "/api/billing/checkout", { token: a.token, body: { plan: "starter" } })).status).toBe(200);
  });

  it("checks Stripe signature timestamps", async () => {
    const raw = "{}";
    const old = 1_000_000;
    const header = `t=${old},v1=${hex(await hmac("SHA-256", "whsec_test", `${old}.${raw}`))}`;
    expect(await verifyStripeSignature("whsec_test", raw, header, old + 10)).toBe(true);
    expect(await verifyStripeSignature("whsec_test", raw, header, old + 1000)).toBe(false);
  });
});

describe("who sees which clients", () => {
  it("limits agents to clients in their departments or assigned to them", async () => {
    const depts = (await call("GET", "/api/departments", { token: a.token })).data.departments;
    const rentals = depts.find((d: any) => d.name === "Rentals");
    const m = await call("POST", "/api/members", { token: a.token, body: { email: "rita@vista.test", fullName: "Rita Rentals", role: "agent", departmentIds: [rentals.id] } });
    const agent = (await call("POST", "/api/auth/login", { body: { email: "rita@vista.test", password: m.data.temporaryPassword } })).data.token;
    const rent = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550201", text: "apartment for rent?" } });
    const buy = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550202", text: "I want to buy" } });
    const seen = (await call("GET", "/api/contacts", { token: agent })).data.contacts.map((c: any) => c.id);
    expect(seen).toEqual([rent.data.contactId]);
    expect((await call("GET", `/api/contacts/${buy.data.contactId}`, { token: agent })).status).toBe(404);
    expect((await call("PATCH", `/api/contacts/${buy.data.contactId}`, { token: agent, body: { fullName: "x" } })).status).toBe(404);
    expect((await call("GET", "/api/contacts", { token: a.token })).data.contacts).toHaveLength(2);
  });
});

describe("AI and automations", () => {
  it("answers new leads instantly with AI on plans that include it, inside the pack's rules", async () => {
    const ai = fakeAi();
    env.AI = ai;
    await connectWhatsApp(call, a.token);
    const inbound = await signedMeta(metaInbound("555000111", "13055550300", "Hola, busco casa", "wamid.AI1"));
    await call("POST", "/webhooks/meta", { raw: inbound.raw, headers: inbound.headers });
    const convo = (await call("GET", "/api/inbox/conversations", { token: a.token })).data.conversations[0];
    const msgs = (await call("GET", `/api/inbox/conversations/${convo.id}/messages`, { token: a.token })).data.messages;
    const reply = msgs.find((m: any) => m.direction === "outbound");
    expect(reply.ai_generated).toBe(1);
    expect(reply.status).toBe("sent");
    expect(ai.prompts[0].messages[0].content).toContain("fair housing");
    // Round robin assigned the chat to someone in the department.
    expect(convo.assigned_user_id).toBeTruthy();

    const summary = await call("POST", `/api/inbox/conversations/${convo.id}/ai/summary`, { token: a.token });
    expect(summary.data.insight.leadScore).toBe(82);
    expect((await call("GET", `/api/contacts/${convo.contact_id}`, { token: a.token })).data.contact.lead_score).toBe(82);

    const draft = await call("POST", `/api/inbox/conversations/${convo.id}/ai/draft`, { token: a.token });
    expect(draft.data.draft).toContain("presupuesto");
  });

  it("creates a follow-up task instead when AI is not available", async () => {
    await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550301", text: "Hi, I want to sell" } });
    const tasks = (await call("GET", "/api/tasks", { token: a.token })).data.tasks;
    expect(tasks.map((t: any) => t.title)).toContain("Reply to this new client");
  });

  it("sends a review request when a contractor job is completed, using the company's review link", async () => {
    const b = await signup(call, "contractor", "owner@prime.test", "Prime Build");
    await connectWhatsApp(call, b.token, "555000999");
    await call("PATCH", "/api/company", { token: b.token, body: { reviewLink: "https://g.page/r/prime" } });
    const chat = await call("POST", "/api/inbox/simulate-inbound", { token: b.token, body: { phone: "+13055550400", name: "Carl", text: "Kitchen remodel quote please" } });
    const pipes = (await call("GET", "/api/pipelines", { token: b.token })).data.pipelines;
    const project = pipes.find((p: any) => p.pack_key === "project");
    const deal = await call("POST", "/api/deals", { token: b.token, body: { pipelineId: project.id, contactId: chat.data.contactId, title: "Kitchen remodel" } });
    const done = project.stages.find((s: any) => s.pack_key === "completed");
    await call("POST", `/api/deals/${deal.data.id}/move`, { token: b.token, body: { stageId: done.id, notifyClient: false } });
    const msgs = (await call("GET", `/api/inbox/conversations/${chat.data.conversationId}/messages`, { token: b.token })).data.messages;
    expect(msgs.at(-1).body).toBe("Thanks for choosing Prime Build! Would you leave us a quick review? https://g.page/r/prime");
  });
});

describe("analytics", () => {
  it("reports volume, response time and pipeline", async () => {
    await connectWhatsApp(call, a.token);
    const chat = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550500", text: "Hello" } });
    await env.DB.prepare("UPDATE messages SET created_at = datetime('now', '-10 minutes') WHERE conversation_id = ?").bind(chat.data.conversationId).run();
    await call("POST", `/api/inbox/conversations/${chat.data.conversationId}/messages`, { token: a.token, body: { body: "Hi! How can I help?" } });
    const r = await call("GET", "/api/analytics?days=7", { token: a.token });
    expect(r.status).toBe(200);
    expect(r.data.totals.inbound).toBe(1);
    expect(r.data.totals.outbound).toBe(1);
    expect(r.data.totals.medianResponseMinutes).toBeGreaterThanOrEqual(9);
    expect(r.data.departments.length).toBe(4);
    expect(r.data.pipeline.length).toBeGreaterThan(3);
  });
});
