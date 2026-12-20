import { useState } from "react";
import { api, type Me } from "../api.ts";
import { useLoad } from "../hooks.tsx";

const LIMIT_LABELS: Record<string, string> = {
  seats: "Team members",
  whatsappNumbers: "WhatsApp numbers",
  smsNumbers: "SMS numbers",
  contacts: "Clients",
  broadcastSendsPerMonth: "Broadcast sends this month",
  activeAutomations: "Active automations",
  aiDraftsPerMonth: "AI replies and summaries this month",
};

const FEATURE_LABELS: Record<string, string> = {
  aiAutoReplies: "AI auto-replies",
  aiDocumentReading: "AI document reading",
  brandedPortal: "Branded client portal",
  fullAnalytics: "Full analytics",
  integrations: "Integrations",
  customDomain: "Custom domain",
  teamScorecards: "Team scorecards",
  customFields: "Custom fields",
  customRoles: "Custom roles",
  auditLog: "Audit log",
  eSignature: "E-signature",
  aiAgentMode: "AI agent mode",
};

export function Billing({ me }: { me: Me }) {
  const [data] = useLoad<any>("/api/billing");
  const [error, setError] = useState("");
  const canManage = me.capabilities.includes("billing.manage");
  const success = new URLSearchParams(location.search).get("checkout") === "success";

  async function go(path: string, body?: object) {
    setError("");
    try {
      const r = await api("POST", path, body);
      location.href = r.url;
    } catch (e: any) {
      setError(e.message);
    }
  }
  if (!data) return <div className="empty">Loading…</div>;
  return (
    <>
      {success && <p className="ok card">Thanks! Your subscription is being activated. It can take a few seconds to show here.</p>}
      {!data.billingActive && <p className="err card">Your {data.status === "trialing" ? "trial has ended" : "plan is inactive"}. Your data is safe; choose a plan to keep messaging clients.</p>}
      {error && <p className="err card">{error}</p>}
      <div className="card">
        <h3>Current plan: {me.plan.name} <span className="chip">{data.status}</span></h3>
        <p className="note">
          {data.status === "trialing" && data.trialEndsAt && `Trial ends ${data.trialEndsAt.slice(0, 10)}. `}
          {data.currentPeriodEnd && `Renews ${data.currentPeriodEnd.slice(0, 10)}. `}
        </p>
        <table>
          <tbody>
            {Object.entries(data.usage).map(([k, u]: [string, any]) => (
              <tr key={k}>
                <td>{LIMIT_LABELS[k] ?? k}</td>
                <td style={{ width: "50%" }}>
                  <div className="meter"><span style={{ width: `${u.limit ? Math.min(100, (u.used / u.limit) * 100) : 4}%` }} /></div>
                </td>
                <td>{u.used.toLocaleString()} / {u.limit === null ? "unlimited" : u.limit.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.hasSubscription && canManage && <button className="btn ghost" style={{ marginTop: 12 }} onClick={() => go("/api/billing/portal")}>Manage payment method and invoices</button>}
      </div>
      <div className="plans">
        {data.plans.map((p: any) => (
          <div key={p.id} className={`card plan${me.company.plan === p.id ? " current" : ""}`}>
            <h3>{p.name}</h3>
            <div className="price">${p.priceMonthlyUsd}<span>/month</span></div>
            <ul>
              {Object.entries(p.limits).map(([k, v]: [string, any]) => <li key={k}>{v === null || v > 1e9 ? "Unlimited" : v.toLocaleString()} {(LIMIT_LABELS[k] ?? k).toLowerCase().replace("whatsapp", "WhatsApp").replace("sms", "SMS").replace(/^ai /, "AI ")}</li>)}
              {p.features.map((f: string) => <li key={f}>{FEATURE_LABELS[f] ?? f}</li>)}
            </ul>
            {canManage && (
              <button className="btn" disabled={!data.stripeReady || (me.company.plan === p.id && data.status === "active")} onClick={() => go("/api/billing/checkout", { plan: p.id })}>
                {me.company.plan === p.id && data.status === "active" ? "Your plan" : data.hasSubscription ? "Switch plan" : `Choose ${p.name}`}
              </button>
            )}
          </div>
        ))}
      </div>
      {!data.stripeReady && <p className="note">Online payment is not switched on for this server yet.</p>}
      {!canManage && <p className="note">Only the company owner can change the plan.</p>}
    </>
  );
}
