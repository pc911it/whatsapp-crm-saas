import { getPack } from "../../shared/packs/index.ts";
import type { AutomationRecipe } from "../../shared/packs/types.ts";
import { planHasFeature, type PlanId } from "../../shared/plans.ts";
import type { Env } from "../types.ts";
import { AiUnavailable, draftReply } from "./ai.ts";
import { json } from "./http.ts";
import { newId, nowIso } from "./ids.ts";
import { assertWithinLimit, incrementUsage } from "./limits.ts";
import { addNote, conversationFor, resolveParams, sendTemplate, sendText } from "./messaging.ts";

export type AutomationEvent =
  | { type: "new_contact"; contactId: string; conversationId: string }
  | { type: "keyword"; text: string; contactId: string; conversationId: string; messageId: string }
  | { type: "stage_entered"; pipelineKey: string; stageKey: string; dealId: string; contactId: string }
  | { type: "no_reply"; contactId: string; conversationId: string; since: string }
  | { type: "date_field"; contactId: string; field: string; date: string; daysBefore: number };

type Trigger = AutomationRecipe["trigger"];
type Action = AutomationRecipe["actions"][number];

interface AutomationRow {
  id: string;
  pack_key: string;
  name: string;
  trigger_json: string;
  actions_json: string;
}

export function matches(trigger: Trigger, event: AutomationEvent): boolean {
  switch (trigger.type) {
    case "new_contact":
      return event.type === "new_contact";
    case "keyword":
      return event.type === "keyword" && trigger.words.some((w) => event.text.toLowerCase().includes(w.toLowerCase()));
    case "stage_entered":
      return event.type === "stage_entered" && event.pipelineKey === trigger.pipeline && event.stageKey === trigger.stage;
    case "no_reply":
      return event.type === "no_reply";
    case "date_field":
      return event.type === "date_field" && event.field === trigger.field && trigger.daysBefore.includes(event.daysBefore);
    default:
      return false;
  }
}

function dedupeKey(event: AutomationEvent): string {
  switch (event.type) {
    case "new_contact": return `contact:${event.contactId}`;
    case "keyword": return `msg:${event.messageId}`;
    case "stage_entered": return `deal:${event.dealId}:${event.stageKey}:${nowIso().slice(0, 13)}`;
    case "no_reply": return `quiet:${event.conversationId}:${event.since}`;
    case "date_field": return `date:${event.contactId}:${event.field}:${event.date}:${event.daysBefore}`;
  }
}

/** Run every enabled automation whose trigger matches. Each automation runs once per event. */
export async function runAutomations(env: Env, companyId: string, event: AutomationEvent): Promise<Array<{ automation: string; result: string }>> {
  const db = env.DB;
  const company = await db.prepare("SELECT plan, plan_status FROM companies WHERE id = ?").bind(companyId).first<{ plan: PlanId; plan_status: string }>();
  if (!company || company.plan_status === "canceled") return [];
  const rows = await db.prepare("SELECT id, pack_key, name, trigger_json, actions_json FROM automations WHERE company_id = ? AND enabled = 1").bind(companyId).all<AutomationRow>();
  const out: Array<{ automation: string; result: string }> = [];
  for (const a of rows.results) {
    const trigger = json(a.trigger_json) as Trigger;
    if (!matches(trigger, event)) continue;
    const key = dedupeKey(event);
    const claimed = await db
      .prepare("INSERT INTO automation_runs (id, company_id, automation_id, dedupe_key) VALUES (?, ?, ?, ?) ON CONFLICT (automation_id, dedupe_key) DO NOTHING")
      .bind(newId("arn"), companyId, a.id, key)
      .run();
    if (!claimed.meta.changes) continue;
    const results: string[] = [];
    for (const action of json(a.actions_json, []) as Action[]) {
      try {
        results.push(await runAction(env, companyId, company.plan, a, action, event));
      } catch (e) {
        results.push(`error: ${(e as Error).message}`);
      }
    }
    const summary = results.join("; ");
    await db.batch([
      db.prepare("UPDATE automation_runs SET result = ?, detail = ? WHERE automation_id = ? AND dedupe_key = ?").bind(summary.includes("error") ? "error" : "ok", summary.slice(0, 1000), a.id, key),
      db.prepare("UPDATE automations SET runs_count = runs_count + 1 WHERE id = ?").bind(a.id),
    ]);
    out.push({ automation: a.name, result: summary });
  }
  return out;
}

async function conversationOf(db: D1Database, companyId: string, event: AutomationEvent): Promise<string> {
  return "conversationId" in event ? event.conversationId : conversationFor(db, companyId, event.contactId);
}

async function createTask(db: D1Database, companyId: string, title: string, contactId: string, conversationId: string | null): Promise<void> {
  const owner = await db
    .prepare("SELECT COALESCE(cv.assigned_user_id, ct.owner_user_id) AS uid FROM contacts ct LEFT JOIN conversations cv ON cv.contact_id = ct.id AND cv.company_id = ct.company_id WHERE ct.id = ? AND ct.company_id = ?")
    .bind(contactId, companyId)
    .first<{ uid: string | null }>();
  await db
    .prepare("INSERT INTO tasks (id, company_id, title, contact_id, conversation_id, assigned_user_id, due_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'automation')")
    .bind(newId("tsk"), companyId, title, contactId, conversationId, owner?.uid ?? null, nowIso(new Date(Date.now() + 86_400_000)))
    .run();
}

/** Round robin inside the chat's department: the active agent with the fewest open chats. */
export async function pickAgent(db: D1Database, companyId: string, conversationId: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT dm.user_id,
              (SELECT COUNT(*) FROM conversations c2 WHERE c2.company_id = dm.company_id AND c2.assigned_user_id = dm.user_id AND c2.status = 'open') AS load
         FROM conversations cv
         JOIN department_members dm ON dm.department_id = cv.department_id AND dm.company_id = cv.company_id
         JOIN memberships m ON m.company_id = dm.company_id AND m.user_id = dm.user_id AND m.is_active = 1 AND m.role IN ('agent', 'manager', 'admin', 'owner')
        WHERE cv.id = ? AND cv.company_id = ?
        ORDER BY load ASC, dm.user_id LIMIT 1`,
    )
    .bind(conversationId, companyId)
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}

async function runAction(env: Env, companyId: string, plan: PlanId, a: AutomationRow, action: Action, event: AutomationEvent): Promise<string> {
  const db = env.DB;
  const conversationId = await conversationOf(db, companyId, event);
  switch (action.type) {
    case "ai_reply": {
      if (!planHasFeature(plan, "aiAutoReplies") || !env.AI) {
        await createTask(db, companyId, "Reply to this new client", event.contactId, conversationId);
        return "task (AI auto-replies not on this plan)";
      }
      const sent = await aiAutoReply(env, companyId, plan, conversationId, action.goal);
      return sent ? "ai reply sent" : "ai reply skipped";
    }
    case "assign": {
      let userId: string | null = null;
      if (action.to === "owner") {
        userId = (await db.prepare("SELECT owner_user_id FROM contacts WHERE id = ? AND company_id = ?").bind(event.contactId, companyId).first<{ owner_user_id: string | null }>())?.owner_user_id ?? null;
      } else {
        userId = await pickAgent(db, companyId, conversationId);
      }
      if (!userId) return "no one to assign";
      await db.prepare("UPDATE conversations SET assigned_user_id = COALESCE(assigned_user_id, ?) WHERE id = ? AND company_id = ?").bind(userId, conversationId, companyId).run();
      return "assigned";
    }
    case "send_template": {
      const company = await db.prepare("SELECT industry FROM companies WHERE id = ?").bind(companyId).first<{ industry: string }>();
      const def = getPack(company!.industry).templates.find((t) => t.key === action.template);
      if (!def) return "template missing";
      const params = await resolveParams(db, companyId, def.params, { contactId: event.contactId, dealId: event.type === "stage_entered" ? event.dealId : undefined });
      if (!params) {
        await createTask(db, companyId, `Send "${def.key.replace(/_/g, " ")}" message`, event.contactId, conversationId);
        return "task (template needs details)";
      }
      const res = await sendTemplate(env, { companyId, conversationId, templateName: def.key, params, authorUserId: null });
      if (!res.ok) {
        await addNote(db, companyId, conversationId, `Automation "${a.name}" could not send: ${res.error}`);
        return `not sent: ${res.error}`;
      }
      return "template sent";
    }
    case "create_task":
      await createTask(db, companyId, action.title, event.contactId, conversationId);
      return "task created";
    case "notify_team":
      await addNote(db, companyId, conversationId, `🔔 ${action.message}`);
      return "team notified";
    case "move_stage": {
      if (event.type !== "stage_entered") return "skipped";
      const stage = await db
        .prepare("SELECT s.id FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id WHERE s.company_id = ? AND p.pack_key = ? AND s.pack_key = ?")
        .bind(companyId, action.pipeline, action.stage)
        .first<{ id: string }>();
      if (!stage) return "stage missing";
      await db.prepare("UPDATE deals SET stage_id = ?, stage_changed_at = ? WHERE id = ? AND company_id = ?").bind(stage.id, nowIso(), event.dealId, companyId).run();
      return "moved";
    }
  }
}

/** Send an AI reply when the plan and the monthly AI allowance allow it. */
export async function aiAutoReply(env: Env, companyId: string, plan: PlanId, conversationId: string, goal?: string): Promise<boolean> {
  try {
    await assertWithinLimit(env.DB, companyId, plan, "aiDraftsPerMonth");
    const text = await draftReply(env, companyId, conversationId, goal);
    if (!text) return false;
    await incrementUsage(env.DB, companyId, "aiDraftsPerMonth");
    const res = await sendText(env, { companyId, conversationId, body: text, authorUserId: null, aiGenerated: true });
    return res.ok;
  } catch (e) {
    if (e instanceof AiUnavailable) return false;
    console.error("AI auto-reply failed", e);
    return false;
  }
}

/**
 * Everything that happens after a client writes in: automations for new clients and
 * keywords, then the department's AI auto-reply when no person has the chat yet.
 */
export async function afterInbound(
  env: Env,
  companyId: string,
  r: { contactId: string; conversationId: string; messageId: string; departmentId: string | null; isNewContact: boolean; duplicate?: boolean; optOut?: string },
  text: string,
): Promise<void> {
  if (r.duplicate || r.optOut) return;
  const db = env.DB;
  if (r.isNewContact) await runAutomations(env, companyId, { type: "new_contact", contactId: r.contactId, conversationId: r.conversationId });
  await runAutomations(env, companyId, { type: "keyword", text, contactId: r.contactId, conversationId: r.conversationId, messageId: r.messageId });
  if (!r.departmentId) return;
  const row = await db
    .prepare(
      `SELECT d.ai_auto_reply, cv.assigned_user_id, co.plan,
              (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cv.id AND m.direction = 'outbound' AND m.created_at >= datetime('now', '-2 minutes')) AS recent_out
         FROM conversations cv JOIN departments d ON d.id = cv.department_id JOIN companies co ON co.id = cv.company_id
        WHERE cv.id = ? AND cv.company_id = ?`,
    )
    .bind(r.conversationId, companyId)
    .first<{ ai_auto_reply: number; assigned_user_id: string | null; plan: PlanId; recent_out: number }>();
  if (row?.ai_auto_reply && !row.assigned_user_id && !row.recent_out && planHasFeature(row.plan, "aiAutoReplies")) {
    await aiAutoReply(env, companyId, row.plan, r.conversationId);
  }
}

/** Hourly: quiet conversations (no_reply) and date reminders (date_field) for every company. */
export async function runScheduledAutomations(env: Env): Promise<void> {
  const db = env.DB;
  const autos = await db
    .prepare("SELECT a.company_id, a.trigger_json FROM automations a JOIN companies c ON c.id = a.company_id WHERE a.enabled = 1 AND c.plan_status != 'canceled'")
    .all<{ company_id: string; trigger_json: string }>();
  for (const a of autos.results) {
    const trigger = json(a.trigger_json) as Trigger;
    if (trigger.type === "no_reply") {
      const quiet = await db
        .prepare(
          `SELECT cv.id, cv.contact_id, cv.last_message_at FROM conversations cv
            WHERE cv.company_id = ? AND cv.status = 'open' AND cv.last_message_at <= ?
              AND (SELECT direction FROM messages m WHERE m.conversation_id = cv.id AND m.direction != 'note' ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) = 'outbound'
            LIMIT 100`,
        )
        .bind(a.company_id, nowIso(new Date(Date.now() - trigger.hours * 3_600_000)))
        .all<{ id: string; contact_id: string; last_message_at: string }>();
      for (const q of quiet.results) {
        await runAutomations(env, a.company_id, { type: "no_reply", contactId: q.contact_id, conversationId: q.id, since: q.last_message_at });
      }
    } else if (trigger.type === "date_field") {
      for (const days of trigger.daysBefore) {
        const target = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
        const due = await db
          .prepare(
            `SELECT id AS contact_id FROM contacts WHERE company_id = ? AND json_extract(fields_json, ?) = ?
             UNION SELECT contact_id FROM records WHERE company_id = ? AND contact_id IS NOT NULL AND json_extract(fields_json, ?) = ? LIMIT 200`,
          )
          .bind(a.company_id, `$.${trigger.field}`, target, a.company_id, `$.${trigger.field}`, target)
          .all<{ contact_id: string }>();
        for (const d of due.results) {
          await runAutomations(env, a.company_id, { type: "date_field", contactId: d.contact_id, field: trigger.field, date: target, daysBefore: days });
        }
      }
    }
  }
}
