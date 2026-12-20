# ClientLine (working name)

Multi-company WhatsApp and SMS CRM, sold monthly to realtors, contractors and accounting firms.
Each company signs up, picks its industry, and the app reshapes itself around that industry pack.

## What is in this first foundation

- **Companies (tenants).** Signup creates the company, makes the person its owner (main admin) and installs the industry pack. Every table carries `company_id` and every query filters on it.
- **Roles.** owner, admin, manager, agent, viewer (`src/worker/lib/permissions.ts`). Only owners and admins connect WhatsApp and SMS numbers and manage the team.
- **Departments.** Each company gets the pack's departments (for example Sales, Listings, Rentals, Property management). Inbound chats are routed by keyword or by the number's default department. Agents see only chats in their departments or assigned to them; managers and admins see all; department leads can reassign inside their department.
- **Industry packs** (`src/shared/packs/`): realtor, contractor, accounting. Each defines vocabulary, contact types and custom fields, records (properties, jobs, estimates, tax returns), pipelines and stages with bilingual client messages, WhatsApp templates, automation recipes, AI rules and default departments.
- **Plans** (`src/shared/plans.ts`): Starter, Growth, Pro and a 14-day trial, with limits on seats, numbers, contacts, sends, automations and AI drafts enforced by the API.
- **Inbox.** Conversations, messages, internal notes, assignment, department transfer, and channel choice: WhatsApp inside the 24-hour window, then SMS, otherwise a template is required.
- **Pipelines and deals.** Moving a deal queues the stage's client message in the client's language.
- **Platform console** for us: every company with its plan and usage.
- **Installable app.** The web app is a PWA (manifest and service worker), so it installs on phones and desktops; the API also accepts `Authorization: Bearer` tokens for a future native app.
- **Audit log** of team, channel, department and deal changes.

## Phase 2: live messaging, billing, AI and analytics

- **WhatsApp Embedded Signup.** Each company's owner or admin clicks "Connect WhatsApp with Meta", logs in, and picks or creates their own WhatsApp Business Account. The server swaps Meta's code for a business token, subscribes to the account's webhooks, registers the number and stores the token encrypted (AES-GCM, `ENCRYPTION_KEY`). Pack templates are submitted for Meta approval automatically.
- **Delivery.** Replies go out through the company's own number (Meta Cloud API, Twilio or Telnyx). Retryable failures back off (1, 5, 15, 60 minutes) and a cron retries them. Delivery receipts move messages to sent, delivered and read. STOP/BAJA opt-outs block sending until START.
- **SMS.** Companies connect a number from their own Twilio (we set its webhook) or Telnyx account. Webhooks check Twilio HMAC and Telnyx Ed25519 signatures.
- **Templates.** After the 24-hour window, agents pick an approved template and fill its values.
- **Stripe billing.** Checkout for Starter, Growth and Pro, the customer portal, and a signed webhook that keeps plan and status in sync. When a trial ends or a subscription is canceled, the company is read-only until it pays.
- **Who sees which clients.** Agents and viewers see only clients they own or whose chats are in their departments or assigned to them, across contacts, deals and the inbox.
- **AI (Workers AI).** Draft a reply, summarize a chat with a lead score and next step, and auto-reply to new leads or in departments with AI auto-reply on (Growth and Pro). Each industry pack's rules (fair housing, no tax advice) go into every prompt.
- **Automations engine.** Pack recipes run on new clients, keywords, stage changes, quiet chats and date fields: AI reply, round-robin assignment, templates, tasks, team notes. Messages that need details only a person knows become tasks.
- **Analytics.** Volume per day, typical first-reply time, delivery rate, SLA breaches per department, lead sources, pipeline value, team scorecards (Pro) and plain-language next steps. Platform console shows paying companies and monthly revenue.
- **Installable app.** PNG and maskable icons, iOS home-screen tags, a service worker that caches the app shell and build assets, and a one-screen-at-a-time inbox on phones.

### Settings for production

Set with `npx wrangler secret put NAME`:

| Name | What it is |
| --- | --- |
| `ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts each company's provider tokens. |
| `META_APP_ID`, `META_APP_SECRET` | The Meta app registered as a WhatsApp Tech Provider. |
| `META_CONFIG_ID` | The Facebook Login for Business configuration for Embedded Signup. |
| `META_WEBHOOK_VERIFY_TOKEN` | Any random string; enter the same one in the Meta app's webhook settings. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | From the Stripe dashboard. |
| `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_PRO` | Monthly price ids for the three plans. |

Webhook URLs: Meta `https://<your domain>/webhooks/meta` (fields: messages, message_template_status_update), Stripe `https://<your domain>/webhooks/stripe` (checkout.session.completed, customer.subscription.*, invoice.payment_failed). Twilio and Telnyx URLs are per number and shown when a company connects one.

Local dev runs without a Cloudflare login, so Workers AI is off there; run with `CF_REMOTE_BINDINGS=1` to use it.

## Run it

```bash
pnpm install
npx wrangler d1 migrations apply crm-saas-db --local
pnpm dev            # http://localhost:5173
pnpm test           # API, isolation and permission tests on in-memory SQLite
pnpm typecheck
```

To deploy, create a D1 database (`npx wrangler d1 create crm-saas-db`), put its id in `wrangler.jsonc`, set `PUBLIC_ORIGIN`, then `pnpm db:migrate:remote` and `pnpm deploy`.

## Layout

```
migrations/            D1 schema
src/shared/plans.ts    plans and limits
src/shared/packs/      industry packs
src/worker/            Hono API on Cloudflare Workers
  lib/                 auth, permissions, channels, limits, provisioning, inbound routing,
                       outbound delivery, messaging, automations, AI, encryption
  providers/           Meta WhatsApp Cloud API, Twilio, Telnyx
  routes/              auth, team, channels, crm (contacts, deals, tasks, automations, company),
                       inbox, billing, analytics, webhooks, platform
src/client/            React app
tests/                 vitest suites
```
