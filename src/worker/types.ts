import type { IndustryId } from "../shared/packs/index.ts";
import type { PlanId } from "../shared/plans.ts";
import type { Role } from "./lib/permissions.ts";

export interface Env {
  DB: D1Database;
  MEDIA?: R2Bucket;
  APP_NAME: string;
  PUBLIC_ORIGIN: string;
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
  role: Role;
  /** Department ids the user belongs to. */
  departmentIds: string[];
  /** Department ids the user leads (supervises). */
  leadDepartmentIds: string[];
}

export type AppEnv = { Bindings: Env; Variables: { auth: AuthContext } };
