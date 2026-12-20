import { Hono } from "hono";
import { z } from "zod";
import { PLANS, type LimitKey, type PlanId } from "../../shared/plans.ts";
import { audit } from "../lib/audit.ts";
import { requireCapability } from "../lib/auth.ts";
import { timingSafeEqual } from "../lib/crypto.ts";
import { parseBody } from "../lib/http.ts";
import { nowIso } from "../lib/ids.ts";
import { countFor } from "../lib/limits.ts";
import { hex, hmac } from "../providers/types.ts";
import type { AppEnv, Env } from "../types.ts";

/**
 * Stripe billing: one monthly subscription per company on Starter, Growth or Pro.
 * Checkout and the customer portal are hosted by Stripe; the webhook keeps plan and
 * status in sync. Prices live in Stripe; their ids come from STRIPE_PRICE_* settings.
 */
export const billingRoutes = new Hono<AppEnv>();
export const stripeWebhook = new Hono<AppEnv>();

const PAID: Exclude<PlanId, "trial">[] = ["starter", "growth", "pro"];

export function priceFor(env: Env, plan: PlanId): string | undefined {
  return { starter: env.STRIPE_PRICE_STARTER, growth: env.STRIPE_PRICE_GROWTH, pro: env.STRIPE_PRICE_PRO, trial: undefined }[plan];
}

export function planForPrice(env: Env, priceId: string): PlanId | null {
  return PAID.find((p) => priceFor(env, p) === priceId) ?? null;
}

/** Stripe's API takes form encoding with bracketed keys. */
export function formEncode(obj: Record<string, unknown>, prefix = ""): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") out.push(...formEncode(v as Record<string, unknown>, key));
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

async function stripe(env: Env, path: string, params: Record<string, unknown>): Promise<any> {
  if (!env.STRIPE_SECRET_KEY) throw new Error("Billing is not set up on this server yet");
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded" },
    body: formEncode(params).join("&"),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message ?? `Stripe error ${res.status}`);
  return data;
}

billingRoutes.get("/", async (c) => {
  const auth = c.get("auth");
  const db = c.env.DB;
  const company = await db
    .prepare("SELECT plan, plan_status, trial_ends_at, current_period_end, stripe_customer_id, stripe_subscription_id FROM companies WHERE id = ?")
    .bind(auth.companyId)
    .first<Record<string, string>>();
  const keys = Object.keys(PLANS[auth.plan].limits) as LimitKey[];
  const usage = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, { used: await countFor(db, auth.companyId, k), limit: PLANS[auth.plan].limits[k] === Infinity ? null : PLANS[auth.plan].limits[k] }])));
  return c.json({
    plan: company?.plan,
    status: company?.plan_status,
    trialEndsAt: company?.trial_ends_at,
    currentPeriodEnd: company?.current_period_end,
    hasSubscription: !!company?.stripe_subscription_id,
    billingActive: auth.billingActive,
    stripeReady: !!c.env.STRIPE_SECRET_KEY && PAID.every((p) => priceFor(c.env, p)),
    plans: PAID.map((p) => PLANS[p]),
    usage,
  });
});

/** Start Stripe Checkout for a plan, or send existing subscribers to the portal to change plans. */
billingRoutes.post("/checkout", requireCapability("billing.manage"), async (c) => {
  const body = await parseBody(c, z.object({ plan: z.enum(["starter", "growth", "pro"]) }));
  if (!body.ok) return body.res;
  const auth = c.get("auth");
  const env = c.env;
  const price = priceFor(env, body.data.plan);
  if (!env.STRIPE_SECRET_KEY || !price) return c.json({ error: "Billing is not set up on this server yet" }, 503);
  const company = await env.DB.prepare("SELECT stripe_customer_id, stripe_subscription_id, plan_status FROM companies WHERE id = ?").bind(auth.companyId).first<Record<string, string>>();
  const origin = env.PUBLIC_ORIGIN.replace(/\/$/, "");
  try {
    if (company?.stripe_subscription_id && company.plan_status !== "canceled" && company.stripe_customer_id) {
      const portal = await stripe(env, "billing_portal/sessions", { customer: company.stripe_customer_id, return_url: `${origin}/?view=billing` });
      return c.json({ url: portal.url });
    }
    const session = await stripe(env, "checkout/sessions", {
      mode: "subscription",
      line_items: { 0: { price, quantity: 1 } },
      success_url: `${origin}/?view=billing&checkout=success`,
      cancel_url: `${origin}/?view=billing`,
      client_reference_id: auth.companyId,
      allow_promotion_codes: "true",
      ...(company?.stripe_customer_id ? { customer: company.stripe_customer_id } : { customer_email: auth.email }),
      metadata: { company_id: auth.companyId },
      subscription_data: { metadata: { company_id: auth.companyId } },
    });
    return c.json({ url: session.url });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

billingRoutes.post("/portal", requireCapability("billing.manage"), async (c) => {
  const auth = c.get("auth");
  const company = await c.env.DB.prepare("SELECT stripe_customer_id FROM companies WHERE id = ?").bind(auth.companyId).first<{ stripe_customer_id: string }>();
  if (!company?.stripe_customer_id) return c.json({ error: "No billing account yet. Pick a plan first." }, 409);
  try {
    const portal = await stripe(c.env, "billing_portal/sessions", { customer: company.stripe_customer_id, return_url: `${c.env.PUBLIC_ORIGIN.replace(/\/$/, "")}/?view=billing` });
    return c.json({ url: portal.url });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

/** Stripe-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">; reject anything older than 5 minutes. */
export async function verifyStripeSignature(secret: string | undefined, raw: string, header: string | undefined, nowSec = Date.now() / 1000): Promise<boolean> {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]).filter((p) => p.length === 2 && p[0] !== "v1"));
  const sigs = header.split(",").filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  const t = Number(parts.t);
  if (!t || Math.abs(nowSec - t) > 300) return false;
  const expected = hex(await hmac("SHA-256", secret, `${parts.t}.${raw}`));
  return sigs.some((s) => timingSafeEqual(s, expected));
}

export function mapStripeStatus(s: string): string | null {
  if (s === "active" || s === "trialing") return "active";
  if (s === "past_due" || s === "unpaid") return "past_due";
  if (s === "canceled" || s === "incomplete_expired") return "canceled";
  return null;
}

stripeWebhook.post("/", async (c) => {
  const raw = await c.req.text();
  if (!(await verifyStripeSignature(c.env.STRIPE_WEBHOOK_SECRET, raw, c.req.header("stripe-signature")))) return c.text("Bad signature", 400);
  const event = JSON.parse(raw);
  const db = c.env.DB;
  const fresh = await db.prepare("INSERT INTO processed_events (id, source) VALUES (?, 'stripe') ON CONFLICT (id) DO NOTHING").bind(String(event.id)).run();
  if (!fresh.meta.changes) return c.json({ ok: true, duplicate: true });
  const obj = event.data?.object ?? {};

  const companyFor = async (meta: any, customer: string | undefined) => {
    if (meta?.company_id) {
      const row = await db.prepare("SELECT id FROM companies WHERE id = ?").bind(meta.company_id).first<{ id: string }>();
      if (row) return row.id;
    }
    if (customer) return (await db.prepare("SELECT id FROM companies WHERE stripe_customer_id = ?").bind(customer).first<{ id: string }>())?.id ?? null;
    return null;
  };

  switch (event.type) {
    case "checkout.session.completed": {
      const companyId = await companyFor(obj.metadata ?? { company_id: obj.client_reference_id }, obj.customer);
      if (companyId) {
        await db.prepare("UPDATE companies SET stripe_customer_id = ?, stripe_subscription_id = COALESCE(?, stripe_subscription_id) WHERE id = ?").bind(obj.customer ?? "", obj.subscription ?? null, companyId).run();
      }
      break;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const companyId = await companyFor(obj.metadata, obj.customer);
      if (!companyId) break;
      const item = obj.items?.data?.[0];
      const plan = item?.price?.id ? planForPrice(c.env, item.price.id) : null;
      const status = event.type === "customer.subscription.deleted" ? "canceled" : mapStripeStatus(obj.status);
      const periodEnd = item?.current_period_end ?? obj.current_period_end;
      await db
        .prepare(
          `UPDATE companies SET plan = COALESCE(?, plan), plan_status = COALESCE(?, plan_status), stripe_customer_id = ?,
                  stripe_subscription_id = ?, current_period_end = COALESCE(?, current_period_end) WHERE id = ?`,
        )
        .bind(plan, status, obj.customer ?? "", obj.id ?? "", periodEnd ? nowIso(new Date(periodEnd * 1000)) : null, companyId)
        .run();
      await audit(db, { companyId, userId: null, action: "billing.subscription", detail: { type: event.type, plan, status } });
      break;
    }
    case "invoice.payment_failed": {
      const companyId = await companyFor(obj.subscription_details?.metadata ?? obj.parent?.subscription_details?.metadata, obj.customer);
      if (companyId) await db.prepare("UPDATE companies SET plan_status = 'past_due' WHERE id = ? AND plan_status = 'active'").bind(companyId).run();
      break;
    }
  }
  return c.json({ ok: true });
});
