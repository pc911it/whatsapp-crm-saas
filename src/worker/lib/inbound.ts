import { routeDepartment } from "./channels.ts";
import { newId, nowIso } from "./ids.ts";

/**
 * Record an inbound WhatsApp or SMS message: find or create the contact, open the
 * conversation in the right department, store the message and restart the 24-hour window.
 * Provider webhooks (Meta, Twilio, Telnyx) call this after verifying their signatures.
 */
export async function recordInbound(
  db: D1Database,
  companyId: string,
  input: { phone: string; name?: string; text: string; channel: "whatsapp" | "sms"; externalId?: string },
): Promise<{ contactId: string; conversationId: string; messageId: string; departmentId: string | null; isNewContact: boolean }> {
  const now = nowIso();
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
  await db.batch([
    db
      .prepare(
        `INSERT INTO messages (id, company_id, conversation_id, direction, channel, body, status, external_id, created_at)
         VALUES (?, ?, ?, 'inbound', ?, ?, 'received', ?, ?)`,
      )
      .bind(messageId, companyId, convo.id, input.channel, input.text, input.externalId ?? "", now),
    db
      .prepare(
        `UPDATE conversations SET department_id = COALESCE(department_id, ?), status = 'open', last_message_at = ?,
                last_message_preview = ?, unread_count = unread_count + 1 WHERE id = ? AND company_id = ?`,
      )
      .bind(departmentId, now, input.text.slice(0, 140), convo.id, companyId),
  ]);
  return { contactId: contact.id, conversationId: convo.id, messageId, departmentId, isNewContact };
}
