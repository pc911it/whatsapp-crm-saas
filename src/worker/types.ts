import type { IndustryId } from "../shared/packs/index.ts";
import type { PlanId } from "../shared/plans.ts";
import type { Role } from "./lib/permissions.ts";

/** Minimal shape of the Workers AI binding we use (keeps tests free of the real binding). */
export interface AiBinding {
  run(model: string, input: { messages: Array<{ role: string; content: string }>; max_tokens?: number }): Promise<unknown>;
}

export interface Env {
  DB: D1Database;
  MEDIA?: R2Bucket;
  AI?: AiBinding;
  APP_NAME: string;
  PUBLIC_ORIGIN: string;
  /** Base64 32-byte key that encrypts each company's provider tokens at rest. */
  ENCRYPTION_KEY?: string;
  /** Meta app (Tech Provider) for WhatsApp Embedded Signup. */
  META_APP_ID?: string;
  META_APP_SECRET?: string;
  META_CONFIG_ID?: string;
  META_WEBHOOK_VERIFY_TOKEN?: string;
  META_GRAPH_VERSION?: string;
  /** Stripe billing. */
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_STARTER?: string;
  STRIPE_PRICE_GROWTH?: string;
  STRIPE_PRICE_PRO?: string;
  AI_MODEL?: string;
}

export interface AuthContext {
  userId: string;
  email: string;
  fullName: string;
  isPlatformAdmin: boolean;
  sessionId: string;
  companyId: string;
  companyName: string;
  industry: IndustryId;
  plan: PlanId;
  planStatus: string;
  /** False when the trial ended or the subscription was canceled: the company is read-only until it pays. */
  billingActive: boolean;
  role: Role;
  /** Department ids the user belongs to. */
  departmentIds: string[];
  /** Department ids the user leads (supervises). */
  leadDepartmentIds: string[];
}

export type AppEnv = { Bindings: Env; Variables: { auth: AuthContext } };
