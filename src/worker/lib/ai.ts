import { getPack } from "../../shared/packs/index.ts";
import type { Env } from "../types.ts";
import { json } from "./http.ts";

export const DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export class AiUnavailable extends Error {
  constructor(message = "AI is not set up on this server yet") {
    super(message);
  }
}

interface Context {
  companyName: string;
  industry: string;
  contact: { full_name: string; language: string; contact_type: string; fields_json: string; ai_summary: string };
  messages: Array<{ direction: string; body: string; created_at: string }>;
}

async function loadContext(db: D1Database, companyId: string, conversationId: string): Promise<Context | null> {
  const row = await db
    .prepare(
      `SELECT co.name AS company_name, co.industry, ct.full_name, ct.language, ct.contact_type, ct.fields_json, ct.ai_summary
         FROM conversations cv JOIN contacts ct ON ct.id = cv.contact_id AND ct.company_id = cv.company_id
         JOIN companies co ON co.id = cv.company_id
        WHERE cv.id = ? AND cv.company_id = ?`,
    )
    .bind(conversationId, companyId)
    .first<Record<string, string>>();
  if (!row) return null;
  const msgs = await db
    .prepare("SELECT direction, body, created_at FROM messages WHERE conversation_id = ? AND company_id = ? AND direction != 'note' ORDER BY created_at DESC, rowid DESC LIMIT 20")
    .bind(conversationId, companyId)
    .all<{ direction: string; body: string; created_at: string }>();
  return {
    companyName: row.company_name!,
    industry: row.industry!,
    contact: { full_name: row.full_name!, language: row.language!, contact_type: row.contact_type!, fields_json: row.fields_json!, ai_summary: row.ai_summary ?? "" },
    messages: msgs.results.reverse(),
  };
}

/** The system prompt carries the industry pack's tone, goal and hard rules (fair housing, no tax advice...). */
export function systemPrompt(ctx: Context, goal?: string): string {
  const pack = getPack(ctx.industry);
  const fields = json(ctx.contact.fields_json);
  return [
    `You write WhatsApp and SMS replies for ${ctx.companyName}, a ${pack.name.toLowerCase()} business.`,
    pack.ai.tone,
    `Goal for this conversation: ${goal ?? pack.ai.intakeGoal}`,
    "Never do any of the following:",
    ...pack.ai.neverDo.map((r) => `- ${r}`),
    "- Never invent prices, dates, addresses or facts that are not in the conversation or client record.",
    "- If you are unsure, offer to have a team member follow up.",
    `Reply in ${ctx.contact.language === "es" ? "Spanish" : "the language the client last wrote in (default English)"}.`,
    "Keep it under 60 words, plain text, no markdown, at most one emoji.",
    `Client: ${ctx.contact.full_name}${ctx.contact.contact_type ? ` (${ctx.contact.contact_type})` : ""}.`,
    Object.keys(fields).length ? `Client record: ${JSON.stringify(fields)}` : "",
    ctx.contact.ai_summary ? `What we know so far: ${ctx.contact.ai_summary}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function run(env: Env, messages: Array<{ role: string; content: string }>, maxTokens = 300): Promise<string> {
  if (!env.AI) throw new AiUnavailable();
  let out: { response?: string } | string;
  try {
    out = (await env.AI.run(env.AI_MODEL || DEFAULT_MODEL, { messages, max_tokens: maxTokens })) as { response?: string } | string;
  } catch (e) {
    console.error("Workers AI failed", e);
    throw new AiUnavailable("AI is busy right now. Try again in a moment.");
  }
  const text = typeof out === "string" ? out : (out?.response ?? "");
  return text.trim();
}

const transcript = (ctx: Context) =>
  ctx.messages.map((m) => ({ role: m.direction === "inbound" ? "user" : "assistant", content: m.body })).filter((m) => m.content);

/** Draft the next reply for an agent to review (or for auto-reply when the department allows it). */
export async function draftReply(env: Env, companyId: string, conversationId: string, goal?: string): Promise<string> {
  const ctx = await loadContext(env.DB, companyId, conversationId);
  if (!ctx) throw new Error("Conversation not found");
  const msgs = transcript(ctx);
  if (!msgs.length || msgs.at(-1)!.role !== "user") msgs.push({ role: "user", content: "(Write a friendly follow-up message to the client.)" });
  return (await run(env, [{ role: "system", content: systemPrompt(ctx, goal) }, ...msgs])).replace(/^"|"$/g, "");
}

export interface Insight {
  summary: string;
  leadScore: number;
  nextStep: string;
  sentiment: "positive" | "neutral" | "negative";
}

/** Summarize the conversation and score the lead 0-100, stored on the contact for the team. */
export async function summarize(env: Env, companyId: string, conversationId: string): Promise<Insight> {
  const ctx = await loadContext(env.DB, companyId, conversationId);
  if (!ctx) throw new Error("Conversation not found");
  const pack = getPack(ctx.industry);
  const text = ctx.messages.map((m) => `${m.direction === "inbound" ? "Client" : "Team"}: ${m.body}`).join("\n");
  const raw = await run(
    env,
    [
      {
        role: "system",
        content: `You analyze client conversations for a ${pack.name.toLowerCase()} business. Respond with JSON only: {"summary": string (max 40 words, English), "leadScore": integer 0-100 (how likely they become a paying client soon), "nextStep": string (max 15 words), "sentiment": "positive"|"neutral"|"negative"}.`,
      },
      { role: "user", content: text || "(no messages yet)" },
    ],
    250,
  );
  const parsed = parseInsight(raw);
  await env.DB
    .prepare("UPDATE contacts SET ai_summary = ?, lead_score = ? WHERE company_id = ? AND id = (SELECT contact_id FROM conversations WHERE id = ? AND company_id = ?)")
    .bind(parsed.summary, parsed.leadScore, companyId, conversationId, companyId)
    .run();
  return parsed;
}

export function parseInsight(raw: string): Insight {
  const match = raw.match(/\{[\s\S]*\}/);
  const obj = json(match?.[0] ?? "", {}) as Partial<Insight>;
  const score = Math.max(0, Math.min(100, Math.round(Number(obj.leadScore) || 0)));
  const sentiment = obj.sentiment === "positive" || obj.sentiment === "negative" ? obj.sentiment : "neutral";
  return { summary: String(obj.summary ?? raw.slice(0, 240)), leadScore: score, nextStep: String(obj.nextStep ?? ""), sentiment };
}
