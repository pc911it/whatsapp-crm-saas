import { accountingPack } from "./accounting.ts";
import { contractorPack } from "./contractor.ts";
import { realtorPack } from "./realtor.ts";
import type { FieldDef, IndustryPack } from "./types.ts";

export type { IndustryPack } from "./types.ts";

export const PACKS: Record<IndustryPack["id"], IndustryPack> = {
  realtor: realtorPack,
  contractor: contractorPack,
  accounting: accountingPack,
};

export type IndustryId = keyof typeof PACKS;

export function isIndustryId(value: unknown): value is IndustryId {
  return typeof value === "string" && value in PACKS;
}

export function getPack(id: string): IndustryPack {
  if (!isIndustryId(id)) throw new Error(`Unknown industry pack: ${id}`);
  return PACKS[id];
}

export function contactTypeFields(pack: IndustryPack, contactType: string): FieldDef[] | null {
  return pack.contactTypes.find((c) => c.key === contactType)?.fields ?? null;
}

/**
 * Validate custom field values against the pack. Unknown keys are dropped,
 * values are coerced to the field type, required fields are enforced.
 */
export function validateFields(
  fields: FieldDef[],
  input: Record<string, unknown>,
  { partial = false }: { partial?: boolean } = {},
): { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] } {
  const value: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const f of fields) {
    const raw = input[f.key];
    if (raw === undefined || raw === null || raw === "") {
      if (f.required && !partial) errors.push(`${f.key} is required`);
      continue;
    }
    switch (f.type) {
      case "number":
      case "money": {
        const n = typeof raw === "number" ? raw : Number(String(raw).replace(/[$,\s]/g, ""));
        if (!Number.isFinite(n)) errors.push(`${f.key} must be a number`);
        else value[f.key] = n;
        break;
      }
      case "boolean":
        value[f.key] = raw === true || raw === "true" || raw === 1 || raw === "1";
        break;
      case "multiselect": {
        const arr = Array.isArray(raw) ? raw.map(String) : String(raw).split(",").map((s) => s.trim()).filter(Boolean);
        if (f.options && arr.some((a) => !f.options!.includes(a))) errors.push(`${f.key} has an option that is not allowed`);
        else value[f.key] = arr;
        break;
      }
      case "select":
        if (f.options && !f.options.includes(String(raw))) errors.push(`${f.key} must be one of: ${f.options.join(", ")}`);
        else value[f.key] = String(raw);
        break;
      case "date":
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(raw))) errors.push(`${f.key} must be a YYYY-MM-DD date`);
        else value[f.key] = String(raw);
        break;
      default:
        value[f.key] = String(raw).slice(0, 5000);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}
