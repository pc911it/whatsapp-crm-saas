/**
 * Encrypts each company's provider credentials (Meta business token, Twilio auth token,
 * Telnyx API key) with AES-GCM before they are stored in D1.
 * Format: v1.<ivBase64>.<cipherBase64>
 */
const enc = new TextEncoder();
const dec = new TextDecoder();

const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

async function key(secret: string | undefined): Promise<CryptoKey> {
  if (!secret) throw new Error("ENCRYPTION_KEY is not configured");
  const raw = unb64(secret);
  if (raw.length !== 32) throw new Error("ENCRYPTION_KEY must be 32 bytes, base64 encoded");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSecrets(secret: string | undefined, value: Record<string, string>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(secret), enc.encode(JSON.stringify(value)));
  return `v1.${b64(iv)}.${b64(cipher)}`;
}

export async function decryptSecrets(secret: string | undefined, stored: string): Promise<Record<string, string>> {
  if (!stored) return {};
  const [v, iv, data] = stored.split(".");
  if (v !== "v1" || !iv || !data) throw new Error("Unknown secrets format");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await key(secret), unb64(data));
  return JSON.parse(dec.decode(plain));
}
