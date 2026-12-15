import { beforeEach, describe, expect, it } from "vitest";
import { api, signup, testEnv } from "./helpers/client.ts";

let call: ReturnType<typeof api>;
let a: Awaited<ReturnType<typeof signup>>;
let b: Awaited<ReturnType<typeof signup>>;

beforeEach(async () => {
  call = api(testEnv());
  a = await signup(call, "realtor", "owner@vista.test", "Vista Homes");
  b = await signup(call, "contractor", "owner@prime.test", "Prime Build");
});

describe("signup", () => {
  it("creates the company with its pack installed and the owner as main admin", async () => {
    const me = await call("GET", "/api/auth/me", { token: a.token });
    expect(me.status).toBe(200);
    expect(me.data.role).toBe("owner");
    expect(me.data.company.industry).toBe("realtor");
    expect(me.data.company.plan).toBe("trial");
    expect(me.data.pack.vocabulary.contacts).toBe("Leads");
    expect(me.data.capabilities).toContain("channels.manage");

    const depts = await call("GET", "/api/departments", { token: a.token });
    expect(depts.data.departments.map((d: any) => d.name)).toEqual(["Sales", "Listings", "Property management", "Rentals"]);

    const pipes = await call("GET", "/api/pipelines", { token: b.token });
    expect(pipes.data.pipelines.map((p: any) => p.name)).toEqual(["Projects", "Service calls"]);
    expect(pipes.data.pipelines[0].stages[0].name).toBe("New inquiry");
  });

  it("rejects weak passwords and duplicate emails", async () => {
    const weak = await call("POST", "/api/auth/signup", { body: { companyName: "X Co", industry: "accounting", fullName: "A B", email: "x@x.test", password: "short" } });
    expect(weak.status).toBe(400);
    const dup = await call("POST", "/api/auth/signup", { body: { companyName: "X Co", industry: "accounting", fullName: "A B", email: "owner@vista.test", password: "correct-horse-42" } });
    expect(dup.status).toBe(409);
  });

  it("logs in and rejects a wrong password", async () => {
    expect((await call("POST", "/api/auth/login", { body: { email: "owner@vista.test", password: "nope-nope-1" } })).status).toBe(401);
    const ok = await call("POST", "/api/auth/login", { body: { email: "owner@vista.test", password: "correct-horse-42" } });
    expect(ok.status).toBe(200);
    expect(ok.data.companyId).toBe(a.companyId);
  });
});

describe("company isolation", () => {
  it("never shows one company's contacts, chats or deals to another", async () => {
    const created = await call("POST", "/api/contacts", {
      token: a.token,
      body: { contactType: "buyer", fullName: "María González", phone: "+13055550101", whatsappOptIn: true, fields: { budget_max: "$520,000", beds: 3 } },
    });
    expect(created.status).toBe(201);
    const inbound = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550199", text: "Hola, quiero comprar una casa" } });
    expect(inbound.status).toBe(201);

    expect((await call("GET", "/api/contacts", { token: b.token })).data.contacts).toHaveLength(0);
    expect((await call("GET", `/api/contacts/${created.data.id}`, { token: b.token })).status).toBe(404);
    expect((await call("PATCH", `/api/contacts/${created.data.id}`, { token: b.token, body: { fullName: "Hacked" } })).status).toBe(404);
    expect((await call("GET", "/api/inbox/conversations", { token: b.token })).data.conversations).toHaveLength(0);
    expect((await call("GET", `/api/inbox/conversations/${inbound.data.conversationId}/messages`, { token: b.token })).status).toBe(404);
    expect((await call("POST", `/api/inbox/conversations/${inbound.data.conversationId}/messages`, { token: b.token, body: { body: "hi" } })).status).toBe(404);

    const pipesA = await call("GET", "/api/pipelines", { token: a.token });
    const deal = await call("POST", "/api/deals", { token: a.token, body: { pipelineId: pipesA.data.pipelines[0].id, contactId: created.data.id, title: "Doral home" } });
    expect(deal.status).toBe(201);
    const stageId = pipesA.data.pipelines[0].stages[4].id;
    expect((await call("POST", `/api/deals/${deal.data.id}/move`, { token: b.token, body: { stageId } })).status).toBe(404);
    const pipesB = await call("GET", "/api/pipelines", { token: b.token });
    expect((await call("POST", "/api/deals", { token: b.token, body: { pipelineId: pipesB.data.pipelines[0].id, contactId: created.data.id, title: "x" } })).status).toBe(404);
  });

  it("does not accept another company's departments when adding members", async () => {
    const deptsB = await call("GET", "/api/departments", { token: b.token });
    const res = await call("POST", "/api/members", {
      token: a.token,
      body: { email: "agent@vista.test", fullName: "Agent One", role: "agent", departmentIds: [deptsB.data.departments[0].id] },
    });
    expect(res.status).toBe(400);
  });

  it("validates custom fields against the company's industry pack", async () => {
    const wrongType = await call("POST", "/api/contacts", { token: b.token, body: { contactType: "buyer", fullName: "Not a contractor type" } });
    expect(wrongType.status).toBe(400);
    const badSelect = await call("POST", "/api/contacts", { token: a.token, body: { contactType: "buyer", fullName: "X", fields: { financing: "Bitcoin" } } });
    expect(badSelect.status).toBe(400);
    const record = await call("POST", "/api/records", { token: a.token, body: { recordType: "property", title: "2140 NW 87th Ave", status: "Active", fields: { address: "2140 NW 87th Ave", price: 509000 } } });
    expect(record.status).toBe(201);
    expect((await call("POST", "/api/records", { token: b.token, body: { recordType: "property", title: "x", fields: { address: "y" } } })).status).toBe(400);
  });
});

describe("departments and who talks to whom", () => {
  it("routes inbound chats by keyword and limits agents to their departments", async () => {
    const depts = (await call("GET", "/api/departments", { token: a.token })).data.departments;
    const sales = depts.find((d: any) => d.name === "Sales");
    const rentals = depts.find((d: any) => d.name === "Rentals");

    const add = await call("POST", "/api/members", {
      token: a.token,
      body: { email: "rentals@vista.test", fullName: "Rita Rentals", role: "agent", departmentIds: [rentals.id] },
    });
    expect(add.status).toBe(201);
    expect(add.data.temporaryPassword).toMatch(/^Tmp-/);
    const agent = await call("POST", "/api/auth/login", { body: { email: "rentals@vista.test", password: add.data.temporaryPassword } });
    const agentToken = agent.data.token;

    const rentChat = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550111", text: "Is the apartment for rent still available?" } });
    const buyChat = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550112", text: "I want to buy a house" } });
    expect(rentChat.data.departmentId).toBe(rentals.id);
    expect(buyChat.data.departmentId).toBe(sales.id);

    const visible = (await call("GET", "/api/inbox/conversations", { token: agentToken })).data.conversations;
    expect(visible.map((v: any) => v.id)).toEqual([rentChat.data.conversationId]);
    expect((await call("GET", `/api/inbox/conversations/${buyChat.data.conversationId}/messages`, { token: agentToken })).status).toBe(404);

    // The owner sees everything.
    expect((await call("GET", "/api/inbox/conversations", { token: a.token })).data.conversations).toHaveLength(2);

    // Agents cannot move chats to other departments; the owner can.
    expect((await call("POST", `/api/inbox/conversations/${rentChat.data.conversationId}/assign`, { token: agentToken, body: { departmentId: sales.id } })).status).toBe(403);
    expect((await call("POST", `/api/inbox/conversations/${rentChat.data.conversationId}/assign`, { token: a.token, body: { departmentId: sales.id } })).status).toBe(200);
    expect((await call("GET", "/api/inbox/conversations", { token: agentToken })).data.conversations).toHaveLength(0);

    // Agents cannot connect WhatsApp or manage the team.
    expect((await call("POST", "/api/channels", { token: agentToken, body: { kind: "whatsapp", provider: "meta", displayNumber: "+13055550000" } })).status).toBe(403);
    expect((await call("POST", "/api/members", { token: agentToken, body: { email: "z@z.test", fullName: "Zed Z", role: "agent" } })).status).toBe(403);
  });

  it("lets a department lead reassign chats in their department", async () => {
    const depts = (await call("GET", "/api/departments", { token: a.token })).data.departments;
    const rentals = depts.find((d: any) => d.name === "Rentals");
    const lead = await call("POST", "/api/members", { token: a.token, body: { email: "lead@vista.test", fullName: "Lee Lead", role: "agent", departmentIds: [rentals.id] } });
    const other = await call("POST", "/api/members", { token: a.token, body: { email: "r2@vista.test", fullName: "Ray Two", role: "agent", departmentIds: [rentals.id] } });
    await call("PATCH", `/api/members/${lead.data.userId}`, { token: a.token, body: { departments: [{ id: rentals.id, isLead: true }] } });
    const leadToken = (await call("POST", "/api/auth/login", { body: { email: "lead@vista.test", password: lead.data.temporaryPassword } })).data.token;
    const chat = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550120", text: "rent question" } });
    const res = await call("POST", `/api/inbox/conversations/${chat.data.conversationId}/assign`, { token: leadToken, body: { userId: other.data.userId } });
    expect(res.status).toBe(200);
  });

  it("only owners can create other owners, and admins cannot demote the owner", async () => {
    const admin = await call("POST", "/api/members", { token: a.token, body: { email: "admin@vista.test", fullName: "Ada Admin", role: "admin" } });
    const adminToken = (await call("POST", "/api/auth/login", { body: { email: "admin@vista.test", password: admin.data.temporaryPassword } })).data.token;
    expect((await call("POST", "/api/members", { token: adminToken, body: { email: "o2@vista.test", fullName: "Other Owner", role: "owner" } })).status).toBe(403);
    expect((await call("PATCH", `/api/members/${a.userId}`, { token: adminToken, body: { role: "agent" } })).status).toBe(403);
    // Admins can connect the company's WhatsApp number.
    expect((await call("POST", "/api/channels", { token: adminToken, body: { kind: "whatsapp", provider: "meta", displayNumber: "+13055550000" } })).status).toBe(201);
  });

  it("deactivated employees are signed out immediately", async () => {
    const m = await call("POST", "/api/members", { token: a.token, body: { email: "gone@vista.test", fullName: "Gone Soon", role: "agent" } });
    const t = (await call("POST", "/api/auth/login", { body: { email: "gone@vista.test", password: m.data.temporaryPassword } })).data.token;
    expect((await call("GET", "/api/auth/me", { token: t })).status).toBe(200);
    await call("PATCH", `/api/members/${m.data.userId}`, { token: a.token, body: { isActive: false } });
    expect((await call("GET", "/api/auth/me", { token: t })).status).toBe(401);
  });
});

describe("plan limits", () => {
  it("enforces WhatsApp number and seat limits for the trial plan", async () => {
    expect((await call("POST", "/api/channels", { token: a.token, body: { kind: "whatsapp", provider: "meta", displayNumber: "+13055550000" } })).status).toBe(201);
    const second = await call("POST", "/api/channels", { token: a.token, body: { kind: "whatsapp", provider: "meta", displayNumber: "+13055550001" } });
    expect(second.status).toBe(402);
    for (let i = 0; i < 4; i++) {
      expect((await call("POST", "/api/members", { token: a.token, body: { email: `s${i}@vista.test`, fullName: `Seat ${i}`, role: "agent" } })).status).toBe(201);
    }
    expect((await call("POST", "/api/members", { token: a.token, body: { email: "s9@vista.test", fullName: "Seat 9", role: "agent" } })).status).toBe(402);
  });
});

describe("messaging", () => {
  it("replies on WhatsApp inside the 24-hour window and queues stage updates in the client's language", async () => {
    await call("POST", "/api/channels", { token: a.token, body: { kind: "whatsapp", provider: "meta", displayNumber: "+13055550000" } });
    const chat = await call("POST", "/api/inbox/simulate-inbound", { token: a.token, body: { phone: "+13055550130", name: "Ana", text: "Hola, busco casa" } });
    const sent = await call("POST", `/api/inbox/conversations/${chat.data.conversationId}/messages`, { token: a.token, body: { body: "¡Hola Ana! ¿Qué zona buscas?" } });
    expect(sent.status).toBe(201);
    expect(sent.data.channel).toBe("whatsapp");
    const msgs = (await call("GET", `/api/inbox/conversations/${chat.data.conversationId}/messages`, { token: a.token })).data.messages;
    expect(msgs.map((m: any) => m.direction)).toEqual(["inbound", "outbound"]);

    await call("PATCH", `/api/contacts/${chat.data.contactId}`, { token: a.token, body: { contactType: "buyer", language: "es" } });
    const pipes = (await call("GET", "/api/pipelines", { token: a.token })).data.pipelines;
    const buyer = pipes.find((p: any) => p.pack_key === "buyer");
    const deal = await call("POST", "/api/deals", { token: a.token, body: { pipelineId: buyer.id, contactId: chat.data.contactId, title: "Ana home search" } });
    const showing = buyer.stages.find((s: any) => s.pack_key === "showing");
    const moved = await call("POST", `/api/deals/${deal.data.id}/move`, { token: a.token, body: { stageId: showing.id } });
    expect(moved.data.queuedMessageId).toBeTruthy();
    const after = (await call("GET", `/api/inbox/conversations/${chat.data.conversationId}/messages`, { token: a.token })).data.messages;
    expect(after.at(-1).body).toContain("Tu visita está confirmada");
  });
});
