import { planLimit, type LimitKey, type PlanId } from "../../shared/plans.ts";
import { currentPeriod } from "./ids.ts";

export class LimitError extends Error {
  constructor(public key: LimitKey, public limit: number) {
    super(`Your plan allows ${limit} ${key}. Upgrade to add more.`);
  }
}

/** Current count for a limit, measured from the company's data. */
export async function countFor(db: D1Database, companyId: string, key: LimitKey): Promise<number> {
  const q = (sql: string, ...args: unknown[]) =>
    db.prepare(sql).bind(companyId, ...args).first<{ n: number }>().then((r) => r?.n ?? 0);
  switch (key) {
    case "seats":
      return q("SELECT COUNT(*) AS n FROM memberships WHERE company_id = ? AND is_active = 1");
    case "whatsappNumbers":
      return q("SELECT COUNT(*) AS n FROM channels WHERE company_id = ? AND kind = 'whatsapp'");
    case "smsNumbers":
      return q("SELECT COUNT(*) AS n FROM channels WHERE company_id = ? AND kind = 'sms'");
    case "contacts":
      return q("SELECT COUNT(*) AS n FROM contacts WHERE company_id = ?");
    case "activeAutomations":
      return q("SELECT COUNT(*) AS n FROM automations WHERE company_id = ? AND enabled = 1");
    case "broadcastSendsPerMonth":
    case "aiDraftsPerMonth":
      return q("SELECT count AS n FROM usage_counters WHERE company_id = ? AND period = ? AND metric = ?", currentPeriod(), key);
  }
}

/** Throws LimitError when adding `adding` more would pass the plan limit. */
export async function assertWithinLimit(db: D1Database, companyId: string, plan: PlanId, key: LimitKey, adding = 1): Promise<void> {
  const limit = planLimit(plan, key);
  if (limit === Infinity) return;
  if ((await countFor(db, companyId, key)) + adding > limit) throw new LimitError(key, limit);
}

export async function incrementUsage(db: D1Database, companyId: string, metric: LimitKey, by = 1): Promise<void> {
  await db
    .prepare(
      `INSERT INTO usage_counters (company_id, period, metric, count) VALUES (?, ?, ?, ?)
       ON CONFLICT (company_id, period, metric) DO UPDATE SET count = count + excluded.count`,
    )
    .bind(companyId, currentPeriod(), metric, by)
    .run();
}
