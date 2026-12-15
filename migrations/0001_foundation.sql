-- Multi-company foundation. Every business table carries company_id, and every
-- query in the API filters on it (see src/worker/lib/tenant.ts).

CREATE TABLE companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  industry TEXT NOT NULL,            -- pack id: realtor | contractor | accounting
  industry_subtype TEXT NOT NULL DEFAULT '',
  pack_version INTEGER NOT NULL DEFAULT 1,
  plan TEXT NOT NULL DEFAULT 'trial', -- trial | starter | growth | pro
  plan_status TEXT NOT NULL DEFAULT 'trialing', -- trialing | active | past_due | canceled
  trial_ends_at TEXT,
  stripe_customer_id TEXT NOT NULL DEFAULT '',
  stripe_subscription_id TEXT NOT NULL DEFAULT '',
  default_language TEXT NOT NULL DEFAULT 'en',
  timezone TEXT NOT NULL DEFAULT 'America/New_York',
  logo_key TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_platform_admin INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A user can belong to several companies (agencies, multi-location owners).
CREATE TABLE memberships (
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'manager', 'agent', 'viewer')),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (company_id, user_id)
);
CREATE INDEX idx_memberships_user ON memberships(user_id);

-- Departments inside a company (Sales, Rentals, Tax, Bookkeeping, Service...).
-- Each WhatsApp/SMS conversation belongs to one department; agents see only the
-- departments they belong to unless their role can see all.
CREATE TABLE departments (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#c8371e',
  routing_keywords TEXT NOT NULL DEFAULT '', -- comma separated, for auto-routing inbound chats
  sla_minutes INTEGER NOT NULL DEFAULT 30,
  ai_auto_reply INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (company_id, name)
);

CREATE TABLE department_members (
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_lead INTEGER NOT NULL DEFAULT 0,      -- department supervisor
  PRIMARY KEY (department_id, user_id)
);
CREATE INDEX idx_department_members_user ON department_members(company_id, user_id);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Channels a company has connected (WhatsApp Cloud API numbers, SMS numbers).
CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('whatsapp', 'sms')),
  provider TEXT NOT NULL,             -- meta | twilio | telnyx
  display_number TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  default_department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  connected_by_user_id TEXT,
  external_id TEXT NOT NULL DEFAULT '', -- phone_number_id or provider sid
  status TEXT NOT NULL DEFAULT 'pending',
  secrets_encrypted TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_channels_company ON channels(company_id);
CREATE UNIQUE INDEX idx_channels_external ON channels(kind, external_id) WHERE external_id != '';

CREATE TABLE contacts (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  contact_type TEXT NOT NULL,          -- defined by the pack, e.g. buyer, homeowner, individual
  full_name TEXT NOT NULL,
  phone_e164 TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT 'en',
  preferred_channel TEXT NOT NULL DEFAULT 'whatsapp',
  whatsapp_opt_in INTEGER NOT NULL DEFAULT 0,
  sms_opt_in INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  fields_json TEXT NOT NULL DEFAULT '{}', -- pack-defined custom fields
  owner_user_id TEXT,
  last_inbound_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_contacts_company ON contacts(company_id, updated_at DESC);
CREATE UNIQUE INDEX idx_contacts_phone ON contacts(company_id, phone_e164) WHERE phone_e164 != '';

-- Pack-defined records beyond contacts: properties, jobs, tax returns, documents.
CREATE TABLE records (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  record_type TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '',
  contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
  fields_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_records_company ON records(company_id, record_type, updated_at DESC);

CREATE TABLE pipelines (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  pack_key TEXT NOT NULL,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  UNIQUE (company_id, pack_key)
);

CREATE TABLE pipeline_stages (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  pack_key TEXT NOT NULL,
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  is_won INTEGER NOT NULL DEFAULT 0,
  is_lost INTEGER NOT NULL DEFAULT 0,
  client_message_en TEXT NOT NULL DEFAULT '',
  client_message_es TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_stages_pipeline ON pipeline_stages(pipeline_id, position);

CREATE TABLE deals (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL REFERENCES pipeline_stages(id),
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  value_cents INTEGER NOT NULL DEFAULT 0,
  owner_user_id TEXT,
  fields_json TEXT NOT NULL DEFAULT '{}',
  stage_changed_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_deals_company ON deals(company_id, pipeline_id, stage_id);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  assigned_user_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'snoozed', 'closed')),
  last_message_at TEXT,
  last_message_preview TEXT NOT NULL DEFAULT '',
  unread_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (company_id, contact_id)
);
CREATE INDEX idx_conversations_company ON conversations(company_id, last_message_at DESC);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound', 'note')),
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'sms', 'internal')),
  body TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'text',   -- text | template | media | card
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued', -- queued | sent | delivered | read | failed | received
  external_id TEXT NOT NULL DEFAULT '',
  author_user_id TEXT,
  ai_generated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_messages_conversation ON messages(conversation_id, created_at);

CREATE TABLE automations (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  pack_key TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  trigger_json TEXT NOT NULL,
  actions_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  runs_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_automations_company ON automations(company_id);

-- Monthly usage counters for plan limits (sends, AI drafts, broadcasts).
CREATE TABLE usage_counters (
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  period TEXT NOT NULL,                -- YYYY-MM
  metric TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, period, metric)
);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  user_id TEXT,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_audit_company ON audit_log(company_id, created_at DESC);
