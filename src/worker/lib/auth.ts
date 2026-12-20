import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { isIndustryId } from "../../shared/packs/index.ts";
import type { PlanId } from "../../shared/plans.ts";
import type { AppEnv, AuthContext } from "../types.ts";
import { randomToken, sha256Hex } from "./crypto.ts";
import { newId, nowIso } from "./ids.ts";
import { can, isRole, type Capability } from "./permissions.ts";

export const SESSION_COOKIE = "sid";
const SESSION_DAYS = 30;

export async function createSession(db: D1Database, userId: string, companyId: string): Promise<{ token: string; id: string }> {
  const token = randomToken();
  const id = newId("ses");
  const expires = nowIso(new Date(Date.now() + SESSION_DAYS * 86_400_000));
  await db
    .prepare("INSERT INTO sessions (id, user_id, company_id, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, userId, companyId, await sha256Hex(token), expires)
    .run();
  return { token, id };
}

export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? "; Secure" : ""}`;
}

/** Reads the session from the cookie (web) or an Authorization: Bearer header (mobile app, API). */
export function readToken(c: Context): string | null {
  const header = c.req.header("authorization");
  if (header?.startsWith("Bearer ")) return header.slice(7).trim() || null;
  return getCookie(c, SESSION_COOKIE) ?? null;
}

export async function loadAuth(db: D1Database, token: string): Promise<AuthContext | null> {
  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, u.id AS user_id, u.email, u.full_name, u.is_platform_admin,
              c.id AS company_id, c.name AS company_name, c.industry, c.plan, c.plan_status, c.trial_ends_at, m.role, m.is_active
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         JOIN companies c ON c.id = s.company_id
         JOIN memberships m ON m.company_id = s.company_id AND m.user_id = s.user_id
        WHERE s.token_hash = ?`,
    )
    .bind(await sha256Hex(token))
    .first<Record<string, string | number>>();
  if (!row || !row.is_active || String(row.expires_at) < nowIso()) return null;
  if (!isRole(row.role) || !isIndustryId(row.industry)) return null;

  const depts = await db
    .prepare("SELECT department_id, is_lead FROM department_members WHERE company_id = ? AND user_id = ?")
    .bind(row.company_id, row.user_id)
    .all<{ department_id: string; is_lead: number }>();

  return {
    userId: String(row.user_id),
    email: String(row.email),
    fullName: String(row.full_name),
    isPlatformAdmin: row.is_platform_admin === 1,
    sessionId: String(row.session_id),
    companyId: String(row.company_id),
    companyName: String(row.company_name),
    industry: row.industry,
    plan: row.plan as PlanId,
    planStatus: String(row.plan_status),
    billingActive: isBillingActive(String(row.plan_status), row.trial_ends_at ? String(row.trial_ends_at) : null),
    role: row.role,
    departmentIds: depts.results.map((d) => d.department_id),
    leadDepartmentIds: depts.results.filter((d) => d.is_lead).map((d) => d.department_id),
  };
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = readToken(c);
  const auth = token ? await loadAuth(c.env.DB, token) : null;
  if (!auth) return c.json({ error: "Not signed in" }, 401);
  c.set("auth", auth);
  await next();
};

export function requireCapability(capability: Capability): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!can(c.get("auth").role, capability)) return c.json({ error: "You do not have permission to do this" }, 403);
    await next();
  };
}

export const requirePlatformAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("auth").isPlatformAdmin) return c.json({ error: "Platform admins only" }, 403);
  await next();
};

/** A company can keep working while trialing (until the trial ends), active, or briefly past due. */
export function isBillingActive(planStatus: string, trialEndsAt: string | null, now = nowIso()): boolean {
  if (planStatus === "active" || planStatus === "past_due") return true;
  if (planStatus === "trialing") return !trialEndsAt || trialEndsAt > now;
  return false;
}
