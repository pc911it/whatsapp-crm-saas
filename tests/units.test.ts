import { describe, expect, it } from "vitest";
import { chooseChannel, routeDepartment, whatsappWindowHoursLeft } from "../src/worker/lib/channels.ts";
import { can, canGrantRole, canSeeConversation } from "../src/worker/lib/permissions.ts";
import { PACKS, validateFields } from "../src/shared/packs/index.ts";

const base = { preferred: "whatsapp" as const, whatsappOptIn: true, smsOptIn: true, hasWhatsappChannel: true, hasSmsChannel: true };
const now = new Date("2026-12-14T18:00:00Z");

describe("channel choice", () => {
  it("uses WhatsApp free text inside the 24-hour window", () => {
    expect(chooseChannel({ ...base, lastInboundAt: "2026-12-14 10:00:00", now })).toEqual({ channel: "whatsapp", mode: "free_text", windowHoursLeft: 16 });
  });
  it("falls back to SMS when the window is closed", () => {
    expect(chooseChannel({ ...base, lastInboundAt: "2026-12-12 10:00:00", now })).toEqual({ channel: "sms", mode: "free_text" });
  });
  it("asks for a template when only WhatsApp is available and the window is closed", () => {
    expect(chooseChannel({ ...base, smsOptIn: false, lastInboundAt: null, now })).toEqual({ channel: "whatsapp", mode: "template_required" });
  });
  it("refuses channels the client has not opted in to", () => {
    expect(chooseChannel({ ...base, smsOptIn: false, requested: "sms", lastInboundAt: null, now }).channel).toBeNull();
  });
  it("computes the window", () => {
    expect(whatsappWindowHoursLeft("2026-12-14 17:00:00", now)).toBe(23);
    expect(whatsappWindowHoursLeft(null, now)).toBe(0);
  });
});

describe("department routing", () => {
  const depts = [
    { id: "sales", routing_keywords: "buy,comprar", is_default: 1 },
    { id: "rentals", routing_keywords: "rent,alquiler", is_default: 0 },
  ];
  it("matches keywords and falls back to the default", () => {
    expect(routeDepartment("Busco ALQUILER", depts)).toBe("rentals");
    expect(routeDepartment("hello", depts)).toBe("sales");
  });
});

describe("permissions", () => {
  it("gives agents only their departments", () => {
    const agent = { role: "agent" as const, userId: "u1", departmentIds: ["d1"] };
    expect(canSeeConversation(agent, { department_id: "d1", assigned_user_id: null })).toBe(true);
    expect(canSeeConversation(agent, { department_id: "d2", assigned_user_id: null })).toBe(false);
    expect(canSeeConversation(agent, { department_id: "d2", assigned_user_id: "u1" })).toBe(true);
    expect(can("manager", "channels.manage")).toBe(false);
    expect(can("admin", "channels.manage")).toBe(true);
    expect(canGrantRole("admin", "owner")).toBe(false);
  });
});

describe("industry packs", () => {
  it("every pack is internally consistent", () => {
    for (const pack of Object.values(PACKS)) {
      const contactKeys = new Set(pack.contactTypes.map((c) => c.key));
      const templateKeys = new Set(pack.templates.map((t) => t.key));
      expect(pack.departments.length).toBeGreaterThan(0);
      for (const p of pack.pipelines) {
        expect(p.stages.length).toBeGreaterThan(2);
        for (const ct of p.contactTypes) expect(contactKeys.has(ct), `${pack.id}/${p.key}/${ct}`).toBe(true);
        expect(new Set(p.stages.map((s) => s.key)).size).toBe(p.stages.length);
      }
      for (const a of pack.automations) {
        for (const act of a.actions) if (act.type === "send_template") expect(templateKeys.has(act.template), `${pack.id}/${a.key}`).toBe(true);
        if (a.trigger.type === "stage_entered") {
          const { pipeline, stage } = a.trigger;
          expect(pack.pipelines.find((p) => p.key === pipeline)?.stages.some((s) => s.key === stage), `${pack.id}/${a.key}`).toBe(true);
        }
      }
    }
  });
  it("coerces and validates field values", () => {
    const fields = PACKS.realtor.contactTypes[0]!.fields;
    const ok = validateFields(fields, { budget_max: "$520,000", preapproved: "true", areas: "Doral, Miami Lakes", unknown: "x" });
    expect(ok).toEqual({ ok: true, value: { budget_max: 520000, preapproved: true, areas: ["Doral", "Miami Lakes"] } });
    expect(validateFields(fields, { timeline: "tomorrow" }).ok).toBe(false);
  });
});
