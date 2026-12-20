import { getPack, type IndustryId } from "../../shared/packs/index.ts";
import { TRIAL_DAYS } from "../../shared/plans.ts";
import { newId, nowIso, slugify } from "./ids.ts";
import { paramCount } from "./messaging.ts";

/**
 * Create a company with its owner and install its industry pack: departments,
 * pipelines with stages, and automation recipes (off unless the pack enables them).
 */
export async function provisionCompany(
  db: D1Database,
  input: { name: string; industry: IndustryId; subtype: string; language: "en" | "es"; ownerUserId: string },
): Promise<{ companyId: string; defaultDepartmentId: string }> {
  const pack = getPack(input.industry);
  const companyId = newId("co");
  const slug = `${slugify(input.name)}-${companyId.slice(-5)}`;
  const trialEnds = nowIso(new Date(Date.now() + TRIAL_DAYS * 86_400_000));
  const stmts: D1PreparedStatement[] = [];

  stmts.push(
    db
      .prepare(
        `INSERT INTO companies (id, name, slug, industry, industry_subtype, pack_version, plan, plan_status, trial_ends_at, default_language)
         VALUES (?, ?, ?, ?, ?, ?, 'trial', 'trialing', ?, ?)`,
      )
      .bind(companyId, input.name, slug, pack.id, input.subtype, pack.version, trialEnds, input.language),
    db.prepare("INSERT INTO memberships (company_id, user_id, role) VALUES (?, ?, 'owner')").bind(companyId, input.ownerUserId),
  );

  let defaultDepartmentId = "";
  pack.departments.forEach((d, i) => {
    const id = newId("dep");
    if (i === 0) defaultDepartmentId = id;
    stmts.push(
      db
        .prepare("INSERT INTO departments (id, company_id, name, color, routing_keywords, is_default) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, companyId, d.name, d.color, d.keywords.join(","), i === 0 ? 1 : 0),
    );
  });

  pack.pipelines.forEach((p, pi) => {
    const pipelineId = newId("pip");
    stmts.push(
      db.prepare("INSERT INTO pipelines (id, company_id, pack_key, name, position) VALUES (?, ?, ?, ?, ?)").bind(pipelineId, companyId, p.key, p.name, pi),
    );
    p.stages.forEach((s, si) =>
      stmts.push(
        db
          .prepare(
            `INSERT INTO pipeline_stages (id, company_id, pipeline_id, pack_key, name, position, is_won, is_lost, client_message_en, client_message_es)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(newId("stg"), companyId, pipelineId, s.key, s.name, si, s.won ? 1 : 0, s.lost ? 1 : 0, s.clientMessage?.en ?? "", s.clientMessage?.es ?? ""),
      ),
    );
  });

  for (const a of pack.automations) {
    stmts.push(
      db
        .prepare("INSERT INTO automations (id, company_id, pack_key, name, trigger_json, actions_json, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(newId("aut"), companyId, a.key, a.name, JSON.stringify(a.trigger), JSON.stringify(a.actions), a.enabledByDefault ? 1 : 0),
    );
  }

  // WhatsApp templates start as drafts; they are submitted to Meta when WhatsApp is connected.
  for (const t of pack.templates) {
    for (const lang of ["en", "es"] as const) {
      stmts.push(
        db
          .prepare("INSERT INTO wa_templates (id, company_id, name, language, category, body, param_count) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(newId("tpl"), companyId, t.key, lang, t.category, t.body[lang], paramCount(t.body[lang])),
      );
    }
  }

  await db.batch(stmts);
  return { companyId, defaultDepartmentId };
}
