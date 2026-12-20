import { Hono } from "hono";
import { planHasFeature } from "../../shared/plans.ts";
import { requireCapability } from "../lib/auth.ts";
import { nowIso } from "../lib/ids.ts";
import type { AppEnv } from "../types.ts";

/** Smart analytics: volume, speed to lead, delivery, SLA, pipeline, lead sources and team scorecards. */
export const analyticsRoutes = new Hono<AppEnv>();

const minutesBetween = (a: string, b: string) => (Date.parse(b.replace(" ", "T") + "Z") - Date.parse(a.replace(" ", "T") + "Z")) / 60_000;

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return Math.round((s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2) * 10) / 10;
}

/**
 * Response times: for each run of client messages, minutes until the team's next reply.
 * Returns per-reply samples with the replying user, so we can rank the team.
 */
export function responseSamples(rows: Array<{ conversation_id: string; direction: string; created_at: string; author_user_id: string | null; ai_generated: number }>) {
  const waiting = new Map<string, string>();
  const samples: Array<{ minutes: number; userId: string | null; ai: boolean; hourUtc: number }> = [];
  for (const r of rows) {
    if (r.direction === "inbound") {
      if (!waiting.has(r.conversation_id)) waiting.set(r.conversation_id, r.created_at);
    } else if (r.direction === "outbound") {
      const since = waiting.get(r.conversation_id);
      if (since) {
        samples.push({ minutes: Math.max(0, minutesBetween(since, r.created_at)), userId: r.author_user_id, ai: !!r.ai_generated, hourUtc: Number(since.slice(11, 13)) });
        waiting.delete(r.conversation_id);
      }
    }
  }
  return samples;
}

analyticsRoutes.get("/", requireCapability("reports.view"), async (c) => {
  const auth = c.get("auth");
  const db = c.env.DB;
  const days = Math.min(365, Math.max(1, Number(c.req.query("days") ?? 30) || 30));
  const since = nowIso(new Date(Date.now() - days * 86_400_000));
  const id = auth.companyId;

  const [daily, delivery, msgs, newContacts, sources, depts, stages, won, members] = await Promise.all([
    db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, direction, channel, COUNT(*) AS n FROM messages
          WHERE company_id = ? AND created_at >= ? AND direction != 'note' GROUP BY day, direction, channel ORDER BY day`,
      )
      .bind(id, since)
      .all<{ day: string; direction: string; channel: string; n: number }>(),
    db
      .prepare("SELECT status, COUNT(*) AS n FROM messages WHERE company_id = ? AND created_at >= ? AND direction = 'outbound' GROUP BY status")
      .bind(id, since)
      .all<{ status: string; n: number }>(),
    db
      .prepare(
        `SELECT conversation_id, direction, created_at, author_user_id, ai_generated FROM messages
          WHERE company_id = ? AND created_at >= ? AND direction != 'note' ORDER BY created_at, rowid LIMIT 50000`,
      )
      .bind(id, since)
      .all<{ conversation_id: string; direction: string; created_at: string; author_user_id: string | null; ai_generated: number }>(),
    db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE company_id = ? AND created_at >= ?").bind(id, since).first<{ n: number }>(),
    db
      .prepare("SELECT COALESCE(NULLIF(source, ''), 'Other') AS source, COUNT(*) AS n FROM contacts WHERE company_id = ? AND created_at >= ? GROUP BY 1 ORDER BY n DESC LIMIT 10")
      .bind(id, since)
      .all<{ source: string; n: number }>(),
    db
      .prepare(
        `SELECT d.id, d.name, d.color, d.sla_minutes,
                SUM(CASE WHEN cv.status = 'open' THEN 1 ELSE 0 END) AS open,
                SUM(CASE WHEN cv.waiting_since IS NOT NULL AND cv.status = 'open' THEN 1 ELSE 0 END) AS waiting,
                SUM(CASE WHEN cv.waiting_since IS NOT NULL AND cv.status = 'open' AND cv.waiting_since <= datetime('now', '-' || d.sla_minutes || ' minutes') THEN 1 ELSE 0 END) AS over_sla
           FROM departments d LEFT JOIN conversations cv ON cv.department_id = d.id AND cv.company_id = d.company_id
          WHERE d.company_id = ? GROUP BY d.id ORDER BY d.is_default DESC, d.name`,
      )
      .bind(id)
      .all<Record<string, number | string>>(),
    db
      .prepare(
        `SELECT p.name AS pipeline, s.name AS stage, s.position, s.is_won, s.is_lost, COUNT(dl.id) AS deals, COALESCE(SUM(dl.value_cents), 0) AS value_cents
           FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id
           LEFT JOIN deals dl ON dl.stage_id = s.id AND dl.company_id = s.company_id
          WHERE s.company_id = ? GROUP BY s.id ORDER BY p.position, s.position`,
      )
      .bind(id)
      .all<Record<string, number | string>>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(dl.value_cents), 0) AS value_cents FROM deals dl JOIN pipeline_stages s ON s.id = dl.stage_id
          WHERE dl.company_id = ? AND s.is_won = 1 AND dl.stage_changed_at >= ?`,
      )
      .bind(id, since)
      .first<{ n: number; value_cents: number }>(),
    db.prepare("SELECT u.id, u.full_name, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = ? AND m.is_active = 1").bind(id).all<{ id: string; full_name: string; role: string }>(),
  ]);

  const samples = responseSamples(msgs.results);
  const human = samples.filter((s) => !s.ai);
  const sum = (dir: string) => daily.results.filter((r) => r.direction === dir).reduce((a, r) => a + r.n, 0);
  const outboundRows = msgs.results.filter((m) => m.direction === "outbound");
  const conversationsActive = new Set(msgs.results.map((m) => m.conversation_id)).size;
  const deliveryMap = Object.fromEntries(delivery.results.map((d) => [d.status, d.n]));
  const delivered = (deliveryMap.delivered ?? 0) + (deliveryMap.read ?? 0);
  const attempted = delivered + (deliveryMap.sent ?? 0) + (deliveryMap.failed ?? 0);

  // Speed to lead by hour of day (UTC), to show when coverage is thin.
  const byHour = Array.from({ length: 24 }, (_, h) => median(human.filter((s) => s.hourUtc === h).map((s) => s.minutes)));

  const team = planHasFeature(auth.plan, "teamScorecards")
    ? members.results.map((m) => {
        const mine = human.filter((s) => s.userId === m.id);
        return {
          userId: m.id,
          name: m.full_name,
          role: m.role,
          messagesSent: outboundRows.filter((r) => r.author_user_id === m.id).length,
          replies: mine.length,
          medianResponseMinutes: median(mine.map((s) => s.minutes)),
        };
      }).sort((a, b) => b.messagesSent - a.messagesSent)
    : null;

  const insights: string[] = [];
  const med = median(human.map((s) => s.minutes));
  if (med !== null && med > 15) insights.push(`Your typical first reply takes ${Math.round(med)} minutes. Replying within 5 minutes wins far more leads; turn on AI auto-reply for after-hours.`);
  const over = depts.results.reduce((a, d) => a + Number(d.over_sla ?? 0), 0);
  if (over) insights.push(`${over} chats are waiting longer than their department's target. Check the inbox filter "Waiting".`);
  if (attempted && deliveryMap.failed && deliveryMap.failed / attempted > 0.05) insights.push(`${Math.round((deliveryMap.failed / attempted) * 100)}% of messages failed to deliver. Check opt-ins and your numbers' quality rating.`);
  const ai = samples.filter((s) => s.ai).length;
  if (ai) insights.push(`AI answered ${ai} client messages for you in this period.`);

  return c.json({
    days,
    totals: {
      inbound: sum("inbound"),
      outbound: sum("outbound"),
      aiReplies: ai,
      newContacts: newContacts?.n ?? 0,
      activeConversations: conversationsActive,
      wonDeals: won?.n ?? 0,
      wonValueCents: won?.value_cents ?? 0,
      openPipelineValueCents: stages.results.filter((s) => !s.is_won && !s.is_lost).reduce((a, s) => a + Number(s.value_cents), 0),
      medianResponseMinutes: med,
      deliveryRate: attempted ? Math.round((delivered / attempted) * 1000) / 10 : null,
    },
    daily: daily.results,
    delivery: deliveryMap,
    responseByHourUtc: byHour,
    departments: depts.results,
    pipeline: stages.results,
    sources: sources.results,
    team,
    insights,
  });
});
