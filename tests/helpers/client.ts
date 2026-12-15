import { app } from "../../src/worker/index.ts";
import type { Env } from "../../src/worker/types.ts";
import { createTestDb } from "./d1.ts";

export function testEnv(): Env {
  return { DB: createTestDb(), APP_NAME: "ClientLine", PUBLIC_ORIGIN: "http://localhost:5173" };
}

export function api(env: Env) {
  return async (method: string, path: string, opts: { token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const res = await app.request(path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, env);
    const data = (await res.json()) as any;
    return { status: res.status, data };
  };
}

export async function signup(call: ReturnType<typeof api>, industry: string, email: string, companyName = `${industry} co`) {
  const res = await call("POST", "/api/auth/signup", {
    body: { companyName, industry, fullName: "Owner Person", email, password: "correct-horse-42" },
  });
  if (res.status !== 201) throw new Error(`signup failed: ${JSON.stringify(res.data)}`);
  return res.data as { companyId: string; userId: string; token: string };
}
