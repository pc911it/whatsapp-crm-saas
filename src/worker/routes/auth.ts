import { Hono } from "hono";
import { z } from "zod";
import { getPack, PACKS } from "../../shared/packs/index.ts";
import { PLANS } from "../../shared/plans.ts";
import { audit } from "../lib/audit.ts";
import { createSession, readToken, requireAuth, sessionCookie } from "../lib/auth.ts";
import { hashPassword, sha256Hex, validatePasswordStrength, verifyPassword } from "../lib/crypto.ts";
import { parseBody } from "../lib/http.ts";
import { newId, nowIso } from "../lib/ids.ts";
import { provisionCompany } from "../lib/provision.ts";
import { can } from "../lib/permissions.ts";
import type { AppEnv } from "../types.ts";

export const authRoutes = new Hono<AppEnv>();

const industryIds = Object.keys(PACKS) as [keyof typeof PACKS, ...Array<keyof typeof PACKS>];

const signupSchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  industry: z.enum(industryIds),
  subtype: z.string().trim().max(40).default(""),
  language: z.enum(["en", "es"]).default("en"),
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(1).max(200),
});

const secure = (origin: string) => origin.startsWith("https://");

/** Public: the industries a new company can pick, for the signup wizard. */
authRoutes.get("/industries", (c) =>
  c.json({
    industries: Object.values(PACKS).map((p) => ({ id: p.id, name: p.name, subtypes: p.subtypes, vocabulary: p.vocabulary })),
    plans: Object.values(PLANS).filter((p) => p.id !== "trial"),
  }),
);

/** Create a company, its owner (the main admin) and install the industry pack. */
authRoutes.post("/signup", async (c) => {
  const body = await parseBody(c, signupSchema);
  if (!body.ok) return body.res;
  const { companyName, industry, subtype, language, fullName, email, password } = body.data;
  const weak = validatePasswordStrength(password);
  if (weak) return c.json({ error: weak }, 400);
  if (subtype && !getPack(industry).subtypes.some((s) => s.key === subtype)) return c.json({ error: "Unknown business type" }, 400);

  const db = c.env.DB;
  const existing = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return c.json({ error: "An account with this email already exists. Sign in to add another company." }, 409);

  const userId = newId("usr");
  await db
    .prepare("INSERT INTO users (id, email, full_name, password_hash) VALUES (?, ?, ?, ?)")
    .bind(userId, email, fullName, await hashPassword(password))
    .run();
  const { companyId, defaultDepartmentId } = await provisionCompany(db, { name: companyName, industry, subtype, language, ownerUserId: userId });
  await db
    .prepare("INSERT INTO department_members (company_id, department_id, user_id, is_lead) VALUES (?, ?, ?, 1)")
    .bind(companyId, defaultDepartmentId, userId)
    .run();
  await audit(db, { companyId, userId, action: "company.created", detail: { industry, subtype } });

  const session = await createSession(db, userId, companyId);
  c.header("Set-Cookie", sessionCookie(session.token, secure(c.env.PUBLIC_ORIGIN)));
  return c.json({ companyId, userId, token: session.token }, 201);
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(200),
  companyId: z.string().optional(),
});

authRoutes.post("/login", async (c) => {
  const body = await parseBody(c, loginSchema);
  if (!body.ok) return body.res;
  const db = c.env.DB;
  const user = await db
    .prepare("SELECT id, password_hash FROM users WHERE email = ?")
    .bind(body.data.email)
    .first<{ id: string; password_hash: string }>();
  if (!user || !(await verifyPassword(body.data.password, user.password_hash))) {
    return c.json({ error: "Email or password is incorrect" }, 401);
  }
  const memberships = await db
    .prepare(
      `SELECT m.company_id FROM memberships m JOIN companies c ON c.id = m.company_id
        WHERE m.user_id = ? AND m.is_active = 1 ORDER BY m.created_at`,
    )
    .bind(user.id)
    .all<{ company_id: string }>();
  const ids = memberships.results.map((m) => m.company_id);
  if (!ids.length) return c.json({ error: "Your account is not active in any company" }, 403);
  const companyId = body.data.companyId && ids.includes(body.data.companyId) ? body.data.companyId : ids[0]!;

  await db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(nowIso(), user.id).run();
  const session = await createSession(db, user.id, companyId);
  c.header("Set-Cookie", sessionCookie(session.token, secure(c.env.PUBLIC_ORIGIN)));
  return c.json({ companyId, token: session.token });
});

authRoutes.post("/logout", async (c) => {
  const token = readToken(c);
  if (token) await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  c.header("Set-Cookie", "sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  return c.json({ ok: true });
});

/** Switch the active company for users who belong to several (agencies, multi-location owners). */
authRoutes.post("/switch-company", requireAuth, async (c) => {
  const body = await parseBody(c, z.object({ companyId: z.string() }));
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const member = await c.env.DB
    .prepare("SELECT 1 FROM memberships WHERE company_id = ? AND user_id = ? AND is_active = 1")
    .bind(body.data.companyId, auth.userId)
    .first();
  if (!member) return c.json({ error: "You are not a member of that company" }, 403);
  await c.env.DB.prepare("UPDATE sessions SET company_id = ? WHERE id = ?").bind(body.data.companyId, auth.sessionId).run();
  return c.json({ companyId: body.data.companyId });
});

/** Everything the app needs at start-up: who you are, your company, role, plan and pack. */
authRoutes.get("/me", requireAuth, async (c) => {
  const auth = c.get("auth");
  const db = c.env.DB;
  const [company, companies] = await Promise.all([
    db
      .prepare("SELECT id, name, slug, industry, industry_subtype, plan, plan_status, trial_ends_at, current_period_end, default_language, timezone, review_link, booking_link FROM companies WHERE id = ?")
      .bind(auth.companyId)
      .first(),
    db
      .prepare("SELECT c.id, c.name, m.role FROM memberships m JOIN companies c ON c.id = m.company_id WHERE m.user_id = ? AND m.is_active = 1")
      .bind(auth.userId)
      .all(),
  ]);
  const pack = getPack(auth.industry);
  const capabilities = (
    ["billing.manage", "company.manage", "channels.manage", "members.manage", "departments.manage", "automations.manage",
      "conversations.viewAll", "conversations.reassign", "messages.send", "contacts.write", "deals.write", "reports.view", "audit.view"] as const
  ).filter((cap) => can(auth.role, cap));
  return c.json({
    user: { id: auth.userId, email: auth.email, fullName: auth.fullName, isPlatformAdmin: auth.isPlatformAdmin },
    company,
    companies: companies.results,
    role: auth.role,
    capabilities,
    departmentIds: auth.departmentIds,
    leadDepartmentIds: auth.leadDepartmentIds,
    plan: PLANS[auth.plan],
    planStatus: auth.planStatus,
    billingActive: auth.billingActive,
    pack,
  });
});
