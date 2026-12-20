import { Hono } from "hono";
import { requireAuth } from "./lib/auth.ts";
import { runScheduledAutomations } from "./lib/automations.ts";
import { drainQueue } from "./lib/outbound.ts";
import { analyticsRoutes } from "./routes/analytics.ts";
import { authRoutes } from "./routes/auth.ts";
import { billingRoutes, stripeWebhook } from "./routes/billing.ts";
import { channelRoutes } from "./routes/channels.ts";
import { crmRoutes } from "./routes/crm.ts";
import { inboxRoutes } from "./routes/inbox.ts";
import { platformRoutes } from "./routes/platform.ts";
import { teamRoutes } from "./routes/team.ts";
import { webhookRoutes } from "./routes/webhooks.ts";
import type { AppEnv, Env } from "./types.ts";

export const app = new Hono<AppEnv>();

app.onError((err, c) => {
  console.error("Unhandled error", err);
  return c.json({ error: "Internal server error" }, 500);
});

/** Block cross-site form posts: state-changing browser requests must come from our origin. */
app.use("/api/*", async (c, next) => {
  const method = c.req.method;
  const origin = c.req.header("origin");
  if (method !== "GET" && method !== "HEAD" && origin && origin !== c.env.PUBLIC_ORIGIN && origin !== new URL(c.req.url).origin) {
    return c.json({ error: "Cross-origin request blocked" }, 403);
  }
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});

app.get("/api/health", (c) => c.json({ ok: true, app: c.env.APP_NAME }));
app.route("/api/auth", authRoutes);

// Provider webhooks: signed by Meta, Twilio, Telnyx and Stripe, no session.
app.route("/webhooks/stripe", stripeWebhook);
app.route("/webhooks", webhookRoutes);

app.use("/api/*", requireAuth);

/**
 * When a trial ends or a subscription is canceled the company stays readable, but changes
 * are blocked until someone picks a plan. Billing and platform routes stay open.
 */
app.use("/api/*", async (c, next) => {
  const auth = c.get("auth");
  const path = new URL(c.req.url).pathname;
  if (c.req.method !== "GET" && !auth.billingActive && !path.startsWith("/api/billing") && !path.startsWith("/api/platform") && !auth.isPlatformAdmin) {
    return c.json({ error: "Your plan is inactive. Choose a plan to keep messaging clients.", billingRequired: true }, 402);
  }
  await next();
});

app.route("/api", teamRoutes);
app.route("/api", crmRoutes);
app.route("/api/channels", channelRoutes);
app.route("/api/inbox", inboxRoutes);
app.route("/api/billing", billingRoutes);
app.route("/api/analytics", analyticsRoutes);
app.route("/api/platform", platformRoutes);

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

/** Cron: every minute retry queued messages; at the top of the hour run time-based automations. */
export async function scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
  ctx.waitUntil(drainQueue(env));
  if (new Date(controller.scheduledTime).getUTCMinutes() === 0) ctx.waitUntil(runScheduledAutomations(env));
}

export default { fetch: app.fetch, scheduled } satisfies ExportedHandler<Env>;
