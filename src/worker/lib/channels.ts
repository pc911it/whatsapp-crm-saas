/** WhatsApp lets businesses send free-form messages for 24 hours after the client's last message. */
export const WHATSAPP_WINDOW_HOURS = 24;

export interface ChannelChoiceInput {
  preferred: "whatsapp" | "sms";
  requested?: "whatsapp" | "sms";
  whatsappOptIn: boolean;
  smsOptIn: boolean;
  hasWhatsappChannel: boolean;
  hasSmsChannel: boolean;
  lastInboundAt: string | null; // "YYYY-MM-DD HH:MM:SS" UTC
  now?: Date;
}

export type ChannelChoice =
  | { channel: "whatsapp"; mode: "free_text"; windowHoursLeft: number }
  | { channel: "whatsapp"; mode: "template_required" }
  | { channel: "sms"; mode: "free_text" }
  | { channel: null; reason: string };

export function whatsappWindowHoursLeft(lastInboundAt: string | null, now = new Date()): number {
  if (!lastInboundAt) return 0;
  const last = Date.parse(lastInboundAt.replace(" ", "T") + "Z");
  if (!Number.isFinite(last)) return 0;
  const left = WHATSAPP_WINDOW_HOURS - (now.getTime() - last) / 3_600_000;
  return Math.max(0, Math.round(left * 10) / 10);
}

/**
 * Pick the channel for an outbound message: WhatsApp when the client uses it and the
 * free 24-hour window is open, otherwise SMS when available, otherwise a WhatsApp template.
 */
export function chooseChannel(input: ChannelChoiceInput): ChannelChoice {
  const now = input.now ?? new Date();
  const waOk = input.hasWhatsappChannel && input.whatsappOptIn;
  const smsOk = input.hasSmsChannel && input.smsOptIn;
  const hoursLeft = whatsappWindowHoursLeft(input.lastInboundAt, now);

  if (input.requested === "sms") {
    return smsOk ? { channel: "sms", mode: "free_text" } : { channel: null, reason: "SMS is not connected or the client has not opted in to SMS" };
  }
  if (input.requested === "whatsapp") {
    if (!waOk) return { channel: null, reason: "WhatsApp is not connected or the client has not opted in to WhatsApp" };
    return hoursLeft > 0 ? { channel: "whatsapp", mode: "free_text", windowHoursLeft: hoursLeft } : { channel: "whatsapp", mode: "template_required" };
  }
  if (waOk && hoursLeft > 0) return { channel: "whatsapp", mode: "free_text", windowHoursLeft: hoursLeft };
  if (smsOk && (input.preferred === "sms" || !waOk || hoursLeft === 0)) return { channel: "sms", mode: "free_text" };
  if (waOk) return { channel: "whatsapp", mode: "template_required" };
  return { channel: null, reason: "No connected channel this client has opted in to" };
}

/** Route an inbound message to a department by keyword; falls back to the default department. */
export function routeDepartment(
  text: string,
  departments: Array<{ id: string; routing_keywords: string; is_default: number }>,
): string | null {
  const lower = text.toLowerCase();
  for (const d of departments) {
    const words = d.routing_keywords.split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
    if (words.some((w) => lower.includes(w))) return d.id;
  }
  return departments.find((d) => d.is_default)?.id ?? departments[0]?.id ?? null;
}
