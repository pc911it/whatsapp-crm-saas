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

Messages are queued but not yet delivered: the Meta WhatsApp Cloud API (Embedded Signup) and Twilio/Telnyx senders and webhooks are the next phase. Until then, admins can use "Simulate an incoming message" in the inbox.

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
  lib/                 auth, permissions, channels, limits, provisioning, inbound routing
  routes/              auth, team (members, departments, channels, audit), crm, inbox, platform
src/client/            React app
tests/                 vitest suites
```
