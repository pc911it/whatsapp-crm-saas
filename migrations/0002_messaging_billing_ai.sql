-- Phase 2: real message delivery (Meta WhatsApp Cloud API, Twilio, Telnyx), WhatsApp
-- templates, Stripe billing, tasks, automations engine and analytics support.

-- Channels: Meta account ids, health and the last error from the provider.
ALTER TABLE channels ADD COLUMN waba_id TEXT NOT NULL DEFAULT '';
ALTER TABLE channels ADD COLUMN business_id TEXT NOT NULL DEFAULT '';
ALTER TABLE channels ADD COLUMN quality_rating TEXT NOT NULL DEFAULT '';
ALTER TABLE channels ADD COLUMN last_error TEXT NOT NULL DEFAULT '';
ALTER TABLE channels ADD COLUMN updated_at TEXT;

-- Messages: which number sent it, delivery tracking and retries.
ALTER TABLE messages ADD COLUMN channel_id TEXT;
ALTER TABLE messages ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN error TEXT NOT NULL DEFAULT '';
ALTER TABLE messages ADD COLUMN next_attempt_at TEXT;
ALTER TABLE messages ADD COLUMN sent_at TEXT;
ALTER TABLE messages ADD COLUMN delivered_at TEXT;
ALTER TABLE messages ADD COLUMN read_at TEXT;
CREATE INDEX idx_messages_queue ON messages(status, next_attempt_at) WHERE status = 'queued';
CREATE INDEX idx_messages_external ON messages(external_id) WHERE external_id != '';
CREATE INDEX idx_messages_company_time ON messages(company_id, created_at);

-- Conversations remember the number the client last wrote to, so replies go out from it.
ALTER TABLE conversations ADD COLUMN channel_id TEXT;
ALTER TABLE conversations ADD COLUMN first_response_at TEXT;
ALTER TABLE conversations ADD COLUMN waiting_since TEXT; -- set on inbound, cleared on reply

-- Compliance: STOP / BAJA opt-outs and the AI summary of the client.
ALTER TABLE contacts ADD COLUMN opted_out_at TEXT;
ALTER TABLE contacts ADD COLUMN ai_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN lead_score INTEGER;

-- WhatsApp message templates per company (synced with Meta for approval status).
CREATE TABLE wa_templates (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  channel_id TEXT REFERENCES channels(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  language TEXT NOT NULL,
  category TEXT NOT NULL,
  body TEXT NOT NULL,
  param_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft', -- draft | pending | approved | rejected | paused
  external_id TEXT NOT NULL DEFAULT '',
  rejected_reason TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (company_id, name, language)
);

-- Follow-up tasks (created by people or automations).
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  assigned_user_id TEXT,
  due_at TEXT,
  done_at TEXT,
  source TEXT NOT NULL DEFAULT 'manual', -- manual | automation
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_tasks_company ON tasks(company_id, done_at, due_at);

-- Each automation run, so a recipe fires once per trigger and admins can see history.
CREATE TABLE automation_runs (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  dedupe_key TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT 'ok',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (automation_id, dedupe_key)
);

-- Provider webhooks we already processed (Stripe retries, Meta duplicates).
CREATE TABLE processed_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Billing details from Stripe.
ALTER TABLE companies ADD COLUMN current_period_end TEXT;
ALTER TABLE companies ADD COLUMN extra_seats INTEGER NOT NULL DEFAULT 0;
ALTER TABLE companies ADD COLUMN business_hours_json TEXT NOT NULL DEFAULT '';
-- Links automations can put in templates (review request, booking).
ALTER TABLE companies ADD COLUMN review_link TEXT NOT NULL DEFAULT '';
ALTER TABLE companies ADD COLUMN booking_link TEXT NOT NULL DEFAULT '';
