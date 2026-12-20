import { Hono } from "hono";
import { z } from "zod";
import { PLANS, type PlanId } from "../../shared/plans.ts";
import { requirePlatformAdmin } from "../lib/auth.ts";
import { parseBody } from "../lib/http.ts";
import type { AppEnv } from "../types.ts";

/** Super-admin console for us, the platform operator: every company, its plan and usage. */
export const platformRoutes = new Hono<AppEnv>();

platformRoutes.use("*", requirePlatformAdmin);

platformRoutes.get("/companies", async (c) => {
  const rows = await c.env.DB
    .prepare(
      `SELECT co.id, co.name, co.industry, co.plan, co.plan_status, co.trial_ends_at, co.created_at,
              (SELECT COUNT(*) FROM memberships m WHERE m.company_id = co.id AND m.is_active = 1) AS seats,
              (SELECT COUNT(*) FROM contacts ct WHERE ct.company_id = co.id) AS contacts,
              (SELECT COUNT(*) FROM channels ch WHERE ch.company_id = co.id) AS channels,
              (SELECT COUNT(*) FROM messages ms WHERE ms.company_id = co.id AND ms.created_at >= datetime('now', '-30 days')) AS messages_30d
         FROM companies co ORDER BY co.created_at DESC LIMIT 500`,
    )
    .all<Record<string, string | number>>();
  const paying = rows.results.filter((r) => r.plan_status === "active" || r.plan_status === "past_due");
  const mrrUsd = paying.reduce((a, r) => a + (PLANS[r.plan as PlanId]?.priceMonthlyUsd ?? 0), 0);
  const trialing = rows.results.filter((r) => r.plan_status === "trialing").length;
  return c.json({ companies: rows.results, totals: { companies: rows.results.length, paying: paying.length, trialing, mrrUsd } });
});

platformRoutes.patch("/companies/:id", async (c) => {
  const body = await parseBody(
    c,
    z.object({
      plan: z.enum(["trial", "starter", "growth", "pro"]).optional(),
      planStatus: z.enum(["trialing", "active", "past_due", "canceled"]).optional(),
    }),
  );
  if (!body.ok) return body.res;
  const res = await c.env.DB
    .prepare("UPDATE companies SET plan = COALESCE(?, plan), plan_status = COALESCE(?, plan_status) WHERE id = ?")
    .bind(body.data.plan ?? null, body.data.planStatus ?? null, c.req.param("id"))
    .run();
  if (!res.meta.changes) return c.json({ error: "Company not found" }, 404);
  return c.json({ ok: true });
});
