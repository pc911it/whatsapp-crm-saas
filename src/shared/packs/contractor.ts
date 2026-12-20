import type { IndustryPack } from "./types.ts";

const t = (en: string, es: string) => ({ en, es });

export const contractorPack: IndustryPack = {
  id: "contractor",
  version: 1,
  name: "Contractors and home services",
  subtypes: [
    { key: "general", name: "General contractor or remodeler" },
    { key: "roofing", name: "Roofing" },
    { key: "hvac", name: "HVAC" },
    { key: "plumbing_electrical", name: "Plumbing or electrical" },
    { key: "recurring_service", name: "Pool, lawn or cleaning service" },
  ],
  vocabulary: { contact: "Customer", contacts: "Customers", deal: "Job", deals: "Jobs" },
  departments: [
    { name: "Sales and estimates", keywords: ["quote", "estimate", "cotización", "presupuesto", "price"], color: "#c8371e" },
    { name: "Service and repairs", keywords: ["leak", "broken", "repair", "emergency", "fuga", "reparación"], color: "#3c5a72" },
    { name: "Billing", keywords: ["invoice", "payment", "pay", "factura", "pago"], color: "#1f7a4d" },
    { name: "Field crews", keywords: [], color: "#8a6d1f" },
  ],
  contactTypes: [
    {
      key: "homeowner",
      label: t("Homeowner", "Propietario"),
      fields: [
        { key: "service_address", label: t("Service address", "Dirección del servicio"), type: "address", required: true, aiCollectable: true },
        { key: "access_notes", label: t("Gate code and access notes", "Código y acceso"), type: "longtext" },
        { key: "preferred_times", label: t("Preferred times", "Horario preferido"), type: "text", aiCollectable: true },
      ],
    },
    {
      key: "property_manager",
      label: t("Property manager", "Administrador"),
      fields: [
        { key: "properties_managed", label: t("Properties managed", "Propiedades"), type: "number" },
        { key: "billing_email", label: t("Billing email", "Correo de facturación"), type: "email" },
      ],
    },
    {
      key: "business",
      label: t("Business customer", "Empresa"),
      fields: [{ key: "billing_email", label: t("Billing email", "Correo de facturación"), type: "email" }],
    },
    {
      key: "subcontractor",
      label: t("Subcontractor or supplier", "Subcontratista o proveedor"),
      fields: [
        { key: "trade", label: t("Trade", "Oficio"), type: "text" },
        { key: "insurance_expires", label: t("Insurance expires", "Vence seguro"), type: "date" },
        { key: "license_expires", label: t("License expires", "Vence licencia"), type: "date" },
      ],
    },
  ],
  recordTypes: [
    {
      key: "job_site",
      label: t("Job site", "Obra"),
      labelPlural: t("Job sites", "Obras"),
      statuses: ["Active", "Completed"],
      fields: [
        { key: "address", label: t("Address", "Dirección"), type: "address", required: true },
        { key: "property_type", label: t("Property type", "Tipo"), type: "select", options: ["House", "Condo", "Commercial", "Multifamily"] },
        { key: "permit_number", label: t("Permit #", "Permiso #"), type: "text" },
        { key: "hoa_rules", label: t("HOA rules", "Reglas HOA"), type: "longtext" },
      ],
    },
    {
      key: "estimate",
      label: t("Estimate", "Presupuesto"),
      labelPlural: t("Estimates", "Presupuestos"),
      statuses: ["Draft", "Sent", "Approved", "Declined", "Expired"],
      fields: [
        { key: "total", label: t("Total", "Total"), type: "money" },
        { key: "deposit_pct", label: t("Deposit %", "Depósito %"), type: "number" },
        { key: "scope", label: t("Scope", "Alcance"), type: "longtext" },
        { key: "valid_until", label: t("Valid until", "Válido hasta"), type: "date" },
      ],
    },
    {
      key: "invoice",
      label: t("Invoice", "Factura"),
      labelPlural: t("Invoices", "Facturas"),
      statuses: ["Draft", "Sent", "Partially paid", "Paid", "Overdue"],
      fields: [
        { key: "amount", label: t("Amount", "Monto"), type: "money" },
        { key: "due_date", label: t("Due date", "Vencimiento"), type: "date" },
      ],
    },
  ],
  pipelines: [
    {
      key: "project",
      name: "Projects",
      contactTypes: ["homeowner", "property_manager", "business"],
      stages: [
        { key: "inquiry", name: "New inquiry" },
        { key: "site_visit", name: "Site visit booked", clientMessage: t("Your site visit is booked. We'll text you when we're on the way.", "Tu visita está agendada. Te avisaremos cuando vayamos en camino.") },
        { key: "estimate_sent", name: "Estimate sent" },
        { key: "approved", name: "Approved", clientMessage: t("Thanks for approving! We'll confirm your start date shortly.", "¡Gracias por aprobar! Confirmaremos la fecha de inicio pronto.") },
        { key: "deposit", name: "Deposit paid" },
        { key: "permit", name: "Permit" },
        { key: "scheduled", name: "Scheduled" },
        { key: "in_progress", name: "In progress", clientMessage: t("Work has started on your project.", "Comenzamos el trabajo en tu proyecto.") },
        { key: "inspection", name: "Inspection" },
        { key: "punch_list", name: "Punch list" },
        { key: "final_payment", name: "Final payment" },
        { key: "completed", name: "Completed", won: true, clientMessage: t("Your project is complete. Thank you!", "Tu proyecto está terminado. ¡Gracias!") },
        { key: "lost", name: "Lost", lost: true },
      ],
    },
    {
      key: "service_call",
      name: "Service calls",
      contactTypes: ["homeowner", "property_manager", "business"],
      stages: [
        { key: "request", name: "Request" },
        { key: "dispatched", name: "Dispatched" },
        { key: "on_the_way", name: "On the way", clientMessage: t("Your technician is on the way.", "Tu técnico va en camino.") },
        { key: "on_site", name: "On site" },
        { key: "completed", name: "Completed" },
        { key: "invoiced", name: "Invoiced" },
        { key: "paid", name: "Paid", won: true },
      ],
    },
  ],
  templates: [
    { key: "estimate_ready", params: ["contact.first_name", "deal.title", "manual"], category: "utility", body: t("Hi {{1}}, your estimate for {{2}} is ready: {{3}}", "Hola {{1}}, tu presupuesto para {{2}} está listo: {{3}}") },
    { key: "on_my_way", params: ["contact.first_name", "user.first_name", "manual"], category: "utility", body: t("Hi {{1}}, {{2}} is on the way and should arrive around {{3}}.", "Hola {{1}}, {{2}} va en camino y llegará cerca de las {{3}}.") },
    { key: "invoice_reminder", params: ["contact.first_name", "manual", "manual", "manual"], category: "utility", body: t("Hi {{1}}, invoice {{2}} for {{3}} is due. Pay here: {{4}}", "Hola {{1}}, la factura {{2}} por {{3}} está pendiente. Paga aquí: {{4}}") },
    { key: "review_request", params: ["company.name", "company.review_link"], category: "marketing", body: t("Thanks for choosing {{1}}! Would you leave us a quick review? {{2}}", "¡Gracias por elegir {{1}}! ¿Nos dejas una reseña? {{2}}") },
    { key: "seasonal_service", params: ["contact.first_name", "manual"], category: "marketing", body: t("Hi {{1}}, it's time for your {{2}}. Reply YES to book.", "Hola {{1}}, es momento de tu {{2}}. Responde SÍ para agendar.") },
  ],
  automations: [
    { key: "photo_intake", name: "Photo intake", description: "When a customer sends photos, AI tags the trade and urgency and creates a job.", trigger: { type: "new_contact" }, actions: [{ type: "ai_reply", goal: "collect_photos_and_address" }, { type: "notify_team", message: "New job request" }], enabledByDefault: true },
    { key: "estimate_follow_up", name: "Estimate follow-up", description: "Remind the customer when an estimate has no reply after 48 hours.", trigger: { type: "no_reply", hours: 48 }, actions: [{ type: "send_template", template: "estimate_ready" }], enabledByDefault: true },
    { key: "on_my_way", name: "On my way", description: "Send an ETA when a job moves to On the way.", trigger: { type: "stage_entered", pipeline: "service_call", stage: "on_the_way" }, actions: [{ type: "send_template", template: "on_my_way" }], enabledByDefault: true },
    { key: "review_request", name: "Review request", description: "Ask for a review after a job is completed.", trigger: { type: "stage_entered", pipeline: "project", stage: "completed" }, actions: [{ type: "send_template", template: "review_request" }], enabledByDefault: true },
  ],
  ai: {
    tone: "Friendly, practical contractor office assistant. Short messages, clear next steps.",
    neverDo: ["Quote a firm price before someone from the company reviews the job.", "Give structural, electrical or safety guarantees."],
    intakeGoal: "Find out what needs fixing or building, ask for photos and the service address, judge urgency, and offer a site visit time.",
  },
  dashboard: ["new_inquiries", "estimate_win_rate", "jobs_in_progress", "unpaid_invoices", "lead_sources", "funnel", "agent_response"],
  integrations: ["stripe_payments", "quickbooks", "google_calendar", "google_reviews"],
};
