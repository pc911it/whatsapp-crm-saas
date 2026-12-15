import type { Context } from "hono";
import type { z } from "zod";

export async function parseBody<S extends z.ZodTypeAny>(c: Context, schema: S): Promise<{ ok: true; data: z.output<S> } | { ok: false; res: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, res: c.json({ error: "Request body must be JSON" }, 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, res: c.json({ error: "Invalid request", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, 400) };
  }
  return { ok: true, data: parsed.data };
}

export const json = (value: string | null | undefined, fallback: unknown = {}) => {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
};
