import { routeDepartment } from "./channels.ts";
import { newId, nowIso } from "./ids.ts";

/** Carrier and WhatsApp opt-out keywords, English and Spanish. */
const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "BAJA", "ALTO", "PARAR"]);
const START_WORDS = new Set(["START", "UNSTOP", "ALTA"]);

/**
 * Record an inbound WhatsApp or SMS message: find or create the contact, open the
 * conversation in the right department, store the message and restart the 24-hour window.
 * Provider webhooks (Meta, Twilio, Telnyx) call this after verifying their signatures.
 */
export async function recordInbound(
  db: D1Database,
  companyId: string,
  input: {
    phone: string;
    name?: string;
    text: string;
    channel: "whatsapp" | "sms";
    externalId?: string;
    channelId?: string;
    media?: { id?: string; url?: string; mimeType?: string; kind: string };
  },
): Promise<{ contactId: string; conversationId: string; messageId: string; departmentId: string | null; isNewContact: boolean; duplicate?: boolean; optOut?: "stop" | "start" }> {
  const now = nowIso();
  if (input.externalId) {
    const dup = await db
      .prepare("SELECT m.id, m.conversation_id, cv.contact_id, cv.department_id FROM messages m JOIN conversations cv ON cv.id = m.conversation_id WHERE m.company_id = ? AND m.external_id = ? AND m.direction = 'inbound'")
      .bind(companyId, input.externalId)
      .first<{ id: string; conversation_id: string; contact_id: string; department_id: string | null }>();
    if (dup) return { contactId: dup.contact_id, conversationId: dup.conversation_id, messageId: dup.id, departmentId: dup.department_id, isNewContact: false, duplicate: true };
  }
  const keyword = input.text.trim().toUpperCase();
  const optOut = STOP_WORDS.has(keyword) ? "stop" : START_WORDS.has(keyword) ? "start" : undefined;
  let contact = await db
    .prepare("SELECT id FROM contacts WHERE company_id = ? AND phone_e164 = ?")
    .bind(companyId, input.phone)
    .first<{ id: string }>();
  const isNewContact = !contact;
  const optCol = input.channel === "whatsapp" ? "whatsapp_opt_in" : "sms_opt_in";
  if (!contact) {
    contact = { id: newId("con") };
    await db
      .prepare(
        `INSERT INTO contacts (id, company_id, contact_type, full_name, phone_e164, preferred_channel, ${optCol}, source, last_inbound_at)
         VALUES (?, ?, '', ?, ?, ?, 1, ?, ?)`,
      )
      .bind(contact.id, companyId, input.name || input.phone, input.phone, input.channel, input.channel === "whatsapp" ? "WhatsApp inbound" : "SMS inbound", now)
      .run();
  } else {
    await db
      .prepare(`UPDATE contacts SET last_inbound_at = ?, ${optCol} = 1, updated_at = ? WHERE id = ? AND company_id = ?`)
      .bind(now, now, contact.id, companyId)
      .run();
  }

  let convo = await db
    .prepare("SELECT id, department_id FROM conversations WHERE company_id = ? AND contact_id = ?")
    .bind(companyId, contact.id)
    .first<{ id: string; department_id: string | null }>();
  let departmentId = convo?.department_id ?? null;
  if (!convo || !departmentId) {
    const depts = await db
      .prepare("SELECT id, routing_keywords, is_default FROM departments WHERE company_id = ? ORDER BY is_default DESC, created_at")
      .bind(companyId)
      .all<{ id: string; routing_keywords: string; is_default: number }>();
    departmentId = routeDepartment(input.text, depts.results);
  }
  if (!convo) {
    convo = { id: newId("cnv"), department_id: departmentId };
    await db
      .prepare("INSERT INTO conversations (id, company_id, contact_id, department_id) VALUES (?, ?, ?, ?)")
      .bind(convo.id, companyId, contact.id, departmentId)
      .run();
  }

  const messageId = newId("msg");
  const stmts = [
    db
      .prepare(
        `INSERT INTO messages (id, company_id, conversation_id, direction, channel, body, kind, payload_json, status, external_id, channel_id, created_at)
         VALUES (?, ?, ?, 'inbound', ?, ?, ?, ?, 'received', ?, ?, ?)`,
      )
      .bind(messageId, companyId, convo.id, input.channel, input.text, input.media ? "media" : "text", JSON.stringify(input.media ? { media: input.media } : {}), input.externalId ?? "", input.channelId ?? null, now),
    db
      .prepare(
        `UPDATE conversations SET department_id = COALESCE(department_id, ?), status = 'open', last_message_at = ?,
                last_message_preview = ?, unread_count = unread_count + 1, channel_id = COALESCE(?, channel_id),
                waiting_since = COALESCE(waiting_since, ?) WHERE id = ? AND company_id = ?`,
      )
      .bind(departmentId, now, input.text.slice(0, 140), input.channelId ?? null, now, convo.id, companyId),
  ];
  if (optOut) {
    stmts.push(
      db.prepare("UPDATE contacts SET opted_out_at = ? WHERE id = ? AND company_id = ?").bind(optOut === "stop" ? now : null, contact.id, companyId),
      db
        .prepare("INSERT INTO messages (id, company_id, conversation_id, direction, channel, body, status) VALUES (?, ?, ?, 'note', 'internal', ?, 'sent')")
        .bind(newId("msg"), companyId, convo.id, optOut === "stop" ? "Client opted out (STOP). No more messages will be sent until they reply START." : "Client opted back in (START)."),
    );
  }
  await db.batch(stmts);
  return { contactId: contact.id, conversationId: convo.id, messageId, departmentId, isNewContact, optOut };
}
