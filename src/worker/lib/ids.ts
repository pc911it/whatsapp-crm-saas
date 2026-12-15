const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** Short random id with a readable prefix, e.g. con_k3j9x0q1m2z8. */
export function newId(prefix: string, length = 16): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return `${prefix}_${out}`;
}

export function slugify(value: string): string {
  return (
    value
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "company"
  );
}

export function nowIso(date = new Date()): string {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

export function currentPeriod(date = new Date()): string {
  return date.toISOString().slice(0, 7);
}
