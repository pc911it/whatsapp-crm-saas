import { Hono } from "hono";
import { z } from "zod";
import { audit } from "../lib/audit.ts";
import { requireCapability } from "../lib/auth.ts";
import { hashPassword, randomToken } from "../lib/crypto.ts";
import { parseBody } from "../lib/http.ts";
import { newId } from "../lib/ids.ts";
import { assertWithinLimit, LimitError } from "../lib/limits.ts";
import { canGrantRole, ROLES } from "../lib/permissions.ts";
import type { AppEnv } from "../types.ts";

export const teamRoutes = new Hono<AppEnv>();

const limitResponse = (e: unknown) => {
  if (e instanceof LimitError) return { error: e.message, limit: e.key, max: e.limit } as const;
  throw e;
};

/* ---------------- Members (employees) ---------------- */

teamRoutes.get("/members", async (c) => {
  const { companyId } = c.get("auth");
  const db = c.env.DB;
  const [members, deptRows] = await Promise.all([
    db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.last_login_at, m.role, m.is_active, m.created_at
           FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = ? ORDER BY u.full_name`,
      )
      .bind(companyId)
      .all<Record<string, unknown>>(),
    db.prepare("SELECT user_id, department_id, is_lead FROM department_members WHERE company_id = ?").bind(companyId).all<{ user_id: string; department_id: string; is_lead: number }>(),
  ]);
  return c.json({
    members: members.results.map((m) => ({
      ...m,
      departments: deptRows.results.filter((d) => d.user_id === m.id).map((d) => ({ id: d.department_id, isLead: !!d.is_lead })),
    })),
  });
});

const inviteSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  fullName: z.string().trim().min(2).max(120),
  role: z.enum(ROLES),
  departmentIds: z.array(z.string()).default([]),
});

/**
 * Add an employee. New users get a one-time temporary password that the admin shares
 * (an emailed invite link replaces this once email sending is set up).
 */
teamRoutes.post("/members", requireCapability("members.manage"), async (c) => {
  const body = await parseBody(c, inviteSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  if (!canGrantRole(auth.role, body.data.role)) return c.json({ error: "You cannot grant that role" }, 403);
  try {
    await assertWithinLimit(db, auth.companyId, auth.plan, "seats");
  } catch (e) {
    return c.json(limitResponse(e), 402);
  }
  const validDepts = await ownedDepartmentIds(db, auth.companyId, body.data.departmentIds);
  if (validDepts === null) return c.json({ error: "Unknown department" }, 400);

  let user = await db.prepare("SELECT id FROM users WHERE email = ?").bind(body.data.email).first<{ id: string }>();
  let temporaryPassword: string | null = null;
  if (!user) {
    temporaryPassword = `Tmp-${randomToken(6)}1`;
    user = { id: newId("usr") };
    await db
      .prepare("INSERT INTO users (id, email, full_name, password_hash) VALUES (?, ?, ?, ?)")
      .bind(user.id, body.data.email, body.data.fullName, await hashPassword(temporaryPassword))
      .run();
  }
  const already = await db.prepare("SELECT 1 FROM memberships WHERE company_id = ? AND user_id = ?").bind(auth.companyId, user.id).first();
  if (already) return c.json({ error: "This person is already on the team" }, 409);

  await db.batch([
    db.prepare("INSERT INTO memberships (company_id, user_id, role) VALUES (?, ?, ?)").bind(auth.companyId, user.id, body.data.role),
    ...validDepts.map((d) =>
      db.prepare("INSERT INTO department_members (company_id, department_id, user_id) VALUES (?, ?, ?)").bind(auth.companyId, d, user!.id),
    ),
  ]);
  await audit(db, { companyId: auth.companyId, userId: auth.userId, action: "member.added", target: user.id, detail: { role: body.data.role } });
  return c.json({ userId: user.id, temporaryPassword }, 201);
});

const memberPatch = z.object({
  role: z.enum(ROLES).optional(),
  isActive: z.boolean().optional(),
  departments: z.array(z.object({ id: z.string(), isLead: z.boolean().default(false) })).optional(),
});

teamRoutes.patch("/members/:userId", requireCapability("members.manage"), async (c) => {
  const body = await parseBody(c, memberPatch);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  const userId = c.req.param("userId");
  const target = await db
    .prepare("SELECT role FROM memberships WHERE company_id = ? AND user_id = ?")
    .bind(auth.companyId, userId)
    .first<{ role: (typeof ROLES)[number] }>();
  if (!target) return c.json({ error: "Member not found" }, 404);
  if (target.role === "owner" && auth.role !== "owner") return c.json({ error: "Only an owner can change another owner" }, 403);
  if (body.data.role && !canGrantRole(auth.role, body.data.role)) return c.json({ error: "You cannot grant that role" }, 403);
  if (userId === auth.userId && (body.data.isActive === false || (body.data.role && body.data.role !== auth.role))) {
    return c.json({ error: "You cannot change your own role or deactivate yourself" }, 400);
  }

  const stmts: D1PreparedStatement[] = [];
  if (body.data.role) stmts.push(db.prepare("UPDATE memberships SET role = ? WHERE company_id = ? AND user_id = ?").bind(body.data.role, auth.companyId, userId));
  if (body.data.isActive !== undefined) {
    stmts.push(db.prepare("UPDATE memberships SET is_active = ? WHERE company_id = ? AND user_id = ?").bind(body.data.isActive ? 1 : 0, auth.companyId, userId));
    if (!body.data.isActive) stmts.push(db.prepare("DELETE FROM sessions WHERE company_id = ? AND user_id = ?").bind(auth.companyId, userId));
  }
  if (body.data.departments) {
    const ids = await ownedDepartmentIds(db, auth.companyId, body.data.departments.map((d) => d.id));
    if (ids === null) return c.json({ error: "Unknown department" }, 400);
    stmts.push(db.prepare("DELETE FROM department_members WHERE company_id = ? AND user_id = ?").bind(auth.companyId, userId));
    for (const d of body.data.departments) {
      stmts.push(
        db.prepare("INSERT INTO department_members (company_id, department_id, user_id, is_lead) VALUES (?, ?, ?, ?)").bind(auth.companyId, d.id, userId, d.isLead ? 1 : 0),
      );
    }
  }
  if (stmts.length) await db.batch(stmts);
  await audit(db, { companyId: auth.companyId, userId: auth.userId, action: "member.updated", target: userId, detail: body.data });
  return c.json({ ok: true });
});

/* ---------------- Departments ---------------- */

teamRoutes.get("/departments", async (c) => {
  const { companyId } = c.get("auth");
  const rows = await c.env.DB
    .prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM department_members dm WHERE dm.department_id = d.id) AS member_count,
              (SELECT COUNT(*) FROM conversations cv WHERE cv.department_id = d.id AND cv.status = 'open') AS open_conversations
         FROM departments d WHERE d.company_id = ? ORDER BY d.is_default DESC, d.name`,
    )
    .bind(companyId)
    .all();
  return c.json({ departments: rows.results });
});

const deptSchema = z.object({
  name: z.string().trim().min(2).max(60),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#c8371e"),
  routingKeywords: z.array(z.string().trim().max(40)).max(50).default([]),
  slaMinutes: z.number().int().min(1).max(10_080).default(30),
  aiAutoReply: z.boolean().default(false),
});

teamRoutes.post("/departments", requireCapability("departments.manage"), async (c) => {
  const body = await parseBody(c, deptSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const id = newId("dep");
  try {
    await c.env.DB
      .prepare("INSERT INTO departments (id, company_id, name, color, routing_keywords, sla_minutes, ai_auto_reply) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(id, auth.companyId, body.data.name, body.data.color, body.data.routingKeywords.join(","), body.data.slaMinutes, body.data.aiAutoReply ? 1 : 0)
      .run();
  } catch {
    return c.json({ error: "A department with that name already exists" }, 409);
  }
  await audit(c.env.DB, { companyId: auth.companyId, userId: auth.userId, action: "department.created", target: id });
  return c.json({ id }, 201);
});

teamRoutes.patch("/departments/:id", requireCapability("departments.manage"), async (c) => {
  const body = await parseBody(c, deptSchema.partial());
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const d = body.data;
  const res = await c.env.DB
    .prepare(
      `UPDATE departments SET name = COALESCE(?, name), color = COALESCE(?, color), routing_keywords = COALESCE(?, routing_keywords),
              sla_minutes = COALESCE(?, sla_minutes), ai_auto_reply = COALESCE(?, ai_auto_reply)
        WHERE id = ? AND company_id = ?`,
    )
    .bind(d.name ?? null, d.color ?? null, d.routingKeywords?.join(",") ?? null, d.slaMinutes ?? null, d.aiAutoReply === undefined ? null : d.aiAutoReply ? 1 : 0, c.req.param("id"), auth.companyId)
    .run();
  if (!res.meta.changes) return c.json({ error: "Department not found" }, 404);
  return c.json({ ok: true });
});

teamRoutes.delete("/departments/:id", requireCapability("departments.manage"), async (c) => {
  const auth = c.get("auth");
  const db = c.env.DB;
  const dept = await db.prepare("SELECT is_default FROM departments WHERE id = ? AND company_id = ?").bind(c.req.param("id"), auth.companyId).first<{ is_default: number }>();
  if (!dept) return c.json({ error: "Department not found" }, 404);
  if (dept.is_default) return c.json({ error: "Choose another default department before deleting this one" }, 400);
  const fallback = await db.prepare("SELECT id FROM departments WHERE company_id = ? AND is_default = 1").bind(auth.companyId).first<{ id: string }>();
  await db.batch([
    db.prepare("UPDATE conversations SET department_id = ? WHERE company_id = ? AND department_id = ?").bind(fallback?.id ?? null, auth.companyId, c.req.param("id")),
    db.prepare("DELETE FROM departments WHERE id = ? AND company_id = ?").bind(c.req.param("id"), auth.companyId),
  ]);
  await audit(db, { companyId: auth.companyId, userId: auth.userId, action: "department.deleted", target: c.req.param("id") });
  return c.json({ ok: true });
});

/* ---------------- Channels (WhatsApp and SMS numbers) ---------------- */

teamRoutes.get("/channels", async (c) => {
  const { companyId } = c.get("auth");
  const rows = await c.env.DB
    .prepare("SELECT id, kind, provider, display_number, label, status, default_department_id, created_at FROM channels WHERE company_id = ? ORDER BY created_at")
    .bind(companyId)
    .all();
  return c.json({ channels: rows.results });
});

const channelSchema = z.object({
  kind: z.enum(["whatsapp", "sms"]),
  provider: z.enum(["meta", "twilio", "telnyx"]),
  displayNumber: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Use international format, e.g. +13055550100"),
  label: z.string().trim().max(60).default(""),
  defaultDepartmentId: z.string().optional(),
});

/**
 * Only the company's owner or admins connect numbers. This records the number as pending;
 * Meta Embedded Signup (WhatsApp) or the SMS provider setup completes it in the next phase.
 */
teamRoutes.post("/channels", requireCapability("channels.manage"), async (c) => {
  const body = await parseBody(c, channelSchema);
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const db = c.env.DB;
  if (body.data.kind === "whatsapp" && body.data.provider !== "meta") return c.json({ error: "WhatsApp numbers connect through Meta" }, 400);
  if (body.data.kind === "sms" && body.data.provider === "meta") return c.json({ error: "SMS numbers connect through Twilio or Telnyx" }, 400);
  try {
    await assertWithinLimit(db, auth.companyId, auth.plan, body.data.kind === "whatsapp" ? "whatsappNumbers" : "smsNumbers");
  } catch (e) {
    return c.json(limitResponse(e), 402);
  }
  if (body.data.defaultDepartmentId && (await ownedDepartmentIds(db, auth.companyId, [body.data.defaultDepartmentId])) === null) {
    return c.json({ error: "Unknown department" }, 400);
  }
  const id = newId("chn");
  await db
    .prepare(
      `INSERT INTO channels (id, company_id, kind, provider, display_number, label, default_department_id, connected_by_user_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    )
    .bind(id, auth.companyId, body.data.kind, body.data.provider, body.data.displayNumber, body.data.label, body.data.defaultDepartmentId ?? null, auth.userId)
    .run();
  await audit(db, { companyId: auth.companyId, userId: auth.userId, action: "channel.added", target: id, detail: { kind: body.data.kind } });
  return c.json({ id, status: "pending" }, 201);
});

/* ---------------- Audit log ---------------- */

teamRoutes.get("/audit", requireCapability("audit.view"), async (c) => {
  const rows = await c.env.DB
    .prepare("SELECT a.*, u.full_name AS user_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE a.company_id = ? ORDER BY a.created_at DESC LIMIT 200")
    .bind(c.get("auth").companyId)
    .all();
  return c.json({ entries: rows.results });
});

/** Returns the ids if every one belongs to the company, otherwise null. */
async function ownedDepartmentIds(db: D1Database, companyId: string, ids: string[]): Promise<string[] | null> {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const rows = await db
    .prepare(`SELECT id FROM departments WHERE company_id = ? AND id IN (${unique.map(() => "?").join(",")})`)
    .bind(companyId, ...unique)
    .all<{ id: string }>();
  return rows.results.length === unique.length ? unique : null;
}
