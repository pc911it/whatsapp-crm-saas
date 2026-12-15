import { Hono } from "hono";
import { requireAuth } from "./lib/auth.ts";
import { authRoutes } from "./routes/auth.ts";
import { crmRoutes } from "./routes/crm.ts";
import { inboxRoutes } from "./routes/inbox.ts";
import { platformRoutes } from "./routes/platform.ts";
import { teamRoutes } from "./routes/team.ts";
import type { AppEnv } from "./types.ts";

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

app.use("/api/*", requireAuth);
app.route("/api", teamRoutes);
app.route("/api", crmRoutes);
app.route("/api/inbox", inboxRoutes);
app.route("/api/platform", platformRoutes);

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

export default app;
