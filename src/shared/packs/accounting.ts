import type { IndustryPack } from "./types.ts";

const t = (en: string, es: string) => ({ en, es });

/** Generalized from the Ortiz-Acero accounting system. */
export const accountingPack: IndustryPack = {
  id: "accounting",
  version: 1,
  name: "Accounting, tax and bookkeeping",
  subtypes: [
    { key: "tax", name: "Tax preparation" },
    { key: "bookkeeping", name: "Bookkeeping" },
    { key: "cpa_firm", name: "CPA firm (tax, bookkeeping, advisory)" },
  ],
  vocabulary: { contact: "Client", contacts: "Clients", deal: "Engagement", deals: "Engagements" },
  departments: [
    { name: "Personal tax", keywords: ["w-2", "w2", "1040", "refund", "reembolso", "taxes", "impuestos"], color: "#c8371e" },
    { name: "Business tax", keywords: ["llc", "corporation", "1120", "1065", "ein", "corporación"], color: "#3c5a72" },
    { name: "Bookkeeping", keywords: ["quickbooks", "bank statement", "estado de cuenta", "payroll", "nómina"], color: "#1f7a4d" },
    { name: "Front desk", keywords: [], color: "#8a6d1f" },
  ],
  contactTypes: [
    {
      key: "individual",
      label: t("Individual", "Individuo"),
      fields: [
        { key: "filing_status", label: t("Filing status", "Estado civil tributario"), type: "select", options: ["Single", "Married filing jointly", "Married filing separately", "Head of household", "Qualifying surviving spouse"], aiCollectable: true },
        { key: "date_of_birth", label: t("Date of birth", "Fecha de nacimiento"), type: "date" },
        { key: "ssn_last4", label: t("SSN last 4", "Últimos 4 del SSN"), type: "text" },
        { key: "dependents", label: t("Dependents", "Dependientes"), type: "number", aiCollectable: true },
        { key: "income_types", label: t("Income types", "Tipos de ingreso"), type: "multiselect", options: ["W-2", "1099-NEC", "1099-K", "Rental", "Investments", "Social Security"], aiCollectable: true },
      ],
    },
    {
      key: "business",
      label: t("Business", "Empresa"),
      fields: [
        { key: "legal_name", label: t("Legal name", "Razón social"), type: "text", required: true, aiCollectable: true },
        { key: "entity_type", label: t("Entity type", "Tipo de entidad"), type: "select", options: ["Sole prop", "LLC", "S-Corp 1120-S", "C-Corp 1120", "Partnership 1065", "Nonprofit"], aiCollectable: true },
        { key: "ein", label: t("EIN", "EIN"), type: "text" },
        { key: "state_of_formation", label: t("State", "Estado"), type: "text" },
        { key: "state_registry_number", label: t("State registry # (e.g. Sunbiz)", "Registro estatal (ej. Sunbiz)"), type: "text" },
        { key: "fiscal_year_end", label: t("Fiscal year end", "Cierre fiscal"), type: "text" },
        { key: "accounting_method", label: t("Accounting method", "Método contable"), type: "select", options: ["Cash", "Accrual"] },
        { key: "accounting_software", label: t("Accounting software", "Software contable"), type: "text" },
        { key: "payroll_provider", label: t("Payroll provider", "Proveedor de nómina"), type: "text" },
        { key: "annual_report_due", label: t("Annual report due", "Vence reporte anual"), type: "date" },
      ],
    },
  ],
  recordTypes: [
    {
      key: "tax_return",
      label: t("Tax return", "Declaración"),
      labelPlural: t("Tax returns", "Declaraciones"),
      statuses: ["Not started", "In progress", "Filed", "Accepted", "Rejected", "Extended"],
      fields: [
        { key: "tax_year", label: t("Tax year", "Año fiscal"), type: "number", required: true },
        { key: "form", label: t("Form", "Formulario"), type: "select", options: ["1040", "1120-S", "1120", "1065", "990"] },
        { key: "due_date", label: t("Due date", "Vencimiento"), type: "date" },
        { key: "fee", label: t("Fee", "Honorarios"), type: "money" },
      ],
    },
    {
      key: "document",
      label: t("Document", "Documento"),
      labelPlural: t("Documents", "Documentos"),
      statuses: ["Requested", "Received", "Reviewed"],
      fields: [
        { key: "doc_type", label: t("Type", "Tipo"), type: "select", options: ["W-2", "1099", "1098", "Bank statement", "ID", "Prior return", "Other"] },
        { key: "tax_year", label: t("Tax year", "Año fiscal"), type: "number" },
      ],
    },
  ],
  pipelines: [
    {
      key: "tax_return",
      name: "Tax returns",
      contactTypes: ["individual", "business"],
      stages: [
        { key: "received", name: "Received" },
        { key: "collecting_docs", name: "Collecting documents", clientMessage: t("We've started your file. Please send the documents on your checklist here.", "Abrimos tu expediente. Envía aquí los documentos de tu lista.") },
        { key: "preparation", name: "In preparation", clientMessage: t("We have everything we need and are preparing your return.", "Tenemos todo y estamos preparando tu declaración.") },
        { key: "review", name: "Partner review" },
        { key: "ready_to_sign", name: "Ready to sign", clientMessage: t("Your return is ready to sign. Use the link in your tracker.", "Tu declaración está lista para firmar. Usa el enlace en tu portal.") },
        { key: "filed", name: "Filed", clientMessage: t("Your return has been filed.", "Tu declaración fue presentada.") },
        { key: "accepted", name: "Accepted", won: true, clientMessage: t("Good news: your return was accepted.", "Buenas noticias: tu declaración fue aceptada.") },
      ],
    },
    {
      key: "bookkeeping",
      name: "Monthly bookkeeping",
      contactTypes: ["business"],
      stages: [
        { key: "waiting_statements", name: "Waiting on statements" },
        { key: "categorizing", name: "Categorizing" },
        { key: "reconciling", name: "Reconciling" },
        { key: "reports_sent", name: "Reports sent", won: true },
      ],
    },
  ],
  templates: [
    { key: "missing_documents", params: ["contact.first_name", "manual"], category: "utility", body: t("Hi {{1}}, we still need: {{2}}. Just send a photo here.", "Hola {{1}}, aún necesitamos: {{2}}. Solo envía una foto aquí.") },
    { key: "deadline_reminder", params: ["manual", "manual"], category: "utility", body: t("Reminder: {{1}} is due on {{2}}.", "Recordatorio: {{1}} vence el {{2}}.") },
    { key: "ready_to_sign", params: ["contact.first_name", "manual"], category: "utility", body: t("Hi {{1}}, your return is ready to sign: {{2}}", "Hola {{1}}, tu declaración está lista para firmar: {{2}}") },
    { key: "season_open", params: ["company.name", "company.booking_link"], category: "marketing", body: t("Tax season is open! Book your appointment with {{1}}: {{2}}", "¡Abrió la temporada de impuestos! Agenda tu cita con {{1}}: {{2}}") },
  ],
  automations: [
    { key: "missing_docs", name: "Missing documents", description: "Remind the client every 3 days until checklist items arrive.", trigger: { type: "stage_entered", pipeline: "tax_return", stage: "collecting_docs" }, actions: [{ type: "send_template", template: "missing_documents" }], enabledByDefault: true },
    { key: "deadline_reminders", name: "Deadline reminders", description: "Notify client and preparer 30, 7 and 1 day before a due date.", trigger: { type: "date_field", field: "due_date", daysBefore: [30, 7, 1] }, actions: [{ type: "send_template", template: "deadline_reminder" }, { type: "notify_team", message: "Deadline approaching" }], enabledByDefault: true },
    { key: "ai_intake", name: "Guided WhatsApp intake", description: "Ask personal or business, then the right questions for the return.", trigger: { type: "new_contact" }, actions: [{ type: "ai_reply", goal: "tax_intake" }], enabledByDefault: false },
  ],
  ai: {
    tone: "Professional, reassuring bilingual tax office assistant.",
    neverDo: ["Give tax or legal advice or estimate a refund.", "Ask for a full SSN or bank password in chat."],
    intakeGoal: "Find out if the client is personal or business, confirm filing status or entity type, and send the document checklist.",
  },
  dashboard: ["returns_in_progress", "missing_documents", "turnaround", "filed_this_month", "funnel", "agent_response"],
  integrations: ["quickbooks", "plaid", "state_registry_lookup"],
};
