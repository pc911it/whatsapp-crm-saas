import { newId } from "./ids.ts";

export async function audit(
  db: D1Database,
  entry: { companyId: string; userId: string | null; action: string; target?: string; detail?: unknown },
): Promise<void> {
  await db
    .prepare("INSERT INTO audit_log (id, company_id, user_id, action, target, detail_json) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(newId("aud"), entry.companyId, entry.userId, entry.action, entry.target ?? "", JSON.stringify(entry.detail ?? {}))
    .run();
}
