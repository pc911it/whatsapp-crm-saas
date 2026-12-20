import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { api, ApiError, type Me } from "./api.ts";
import { chip, useLoad } from "./hooks.tsx";
import { Analytics } from "./views/Analytics.tsx";
import { Automations, Settings, Tasks } from "./views/Automations.tsx";
import { Billing } from "./views/Billing.tsx";
import { Channels } from "./views/Channels.tsx";

type View = "inbox" | "pipeline" | "contacts" | "tasks" | "analytics" | "automations" | "team" | "channels" | "billing" | "settings" | "platform";

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const load = useCallback(() => api<Me>("GET", "/api/auth/me").then(setMe).catch(() => setMe(null)), []);
  useEffect(() => void load(), [load]);
  if (me === undefined) return <div className="empty">Loading…</div>;
  if (me === null) return <AuthScreen onDone={load} />;
  return <Shell me={me} reload={load} />;
}

/* ---------------- Sign in and signup wizard ---------------- */

function AuthScreen({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<"login" | "signup">("signup");
  const [industries, setIndustries] = useState<any[]>([]);
  const [f, setF] = useState({ companyName: "", industry: "realtor", subtype: "", language: "en", fullName: "", email: "", password: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => void api("GET", "/api/auth/industries").then((d) => setIndustries(d.industries)), []);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (mode === "signup") await api("POST", "/api/auth/signup", f);
      else await api("POST", "/api/auth/login", { email: f.email, password: f.password });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? [err.message, ...(err.data.issues ?? [])].join(". ") : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }
  const pack = industries.find((i) => i.id === f.industry);

  return (
    <div className="auth">
      <form className="box" onSubmit={submit}>
        <h1>{mode === "signup" ? "Start your free 14-day trial" : "Sign in"}</h1>
        {mode === "signup" && (
          <>
            <label>Company name<input id="companyName" required value={f.companyName} onChange={set("companyName")} /></label>
            <div className="inds" role="radiogroup" aria-label="Industry">
              {industries.map((i) => (
                <button type="button" key={i.id} className={f.industry === i.id ? "on" : ""} onClick={() => setF({ ...f, industry: i.id, subtype: "" })}>
                  <b>{i.name}</b>
                  <div className="note">Manage {i.vocabulary.contacts.toLowerCase()} and {i.vocabulary.deals.toLowerCase()} over WhatsApp and SMS</div>
                </button>
              ))}
            </div>
            {pack && (
              <label>Type of business
                <select id="subtype" value={f.subtype} onChange={set("subtype")}>
                  <option value="">Choose one</option>
                  {pack.subtypes.map((s: any) => <option key={s.key} value={s.key}>{s.name}</option>)}
                </select>
              </label>
            )}
            <label>Language for client messages
              <select id="language" value={f.language} onChange={set("language")}><option value="en">English</option><option value="es">Español</option></select>
            </label>
            <label>Your name<input id="fullName" required value={f.fullName} onChange={set("fullName")} /></label>
          </>
        )}
        <label>Email<input id="email" type="email" required value={f.email} onChange={set("email")} /></label>
        <label>Password<input id="password" type="password" required value={f.password} onChange={set("password")} /></label>
        {mode === "signup" && <span className="note">At least 10 characters with letters and numbers. You become the main admin of your company.</span>}
        {error && <div className="err">{error}</div>}
        <button className="btn" disabled={busy}>{mode === "signup" ? "Create company" : "Sign in"}</button>
        <button type="button" className="note" onClick={() => setMode(mode === "signup" ? "login" : "signup")}>
          {mode === "signup" ? "Already have an account? Sign in" : "New company? Start a free trial"}
        </button>
      </form>
    </div>
  );
}

/* ---------------- App shell ---------------- */

function Shell({ me, reload }: { me: Me; reload: () => void }) {
  const can = (cap: string) => me.capabilities.includes(cap);
  const v = me.pack.vocabulary;
  const views: Array<[View, string, boolean]> = [
    ["inbox", "Inbox", true],
    ["pipeline", v.deals, true],
    ["contacts", v.contacts, true],
    ["tasks", "Tasks", true],
    ["analytics", "Analytics", can("reports.view")],
    ["automations", "Automations", true],
    ["team", "Team and departments", true],
    ["channels", "WhatsApp and SMS", can("channels.manage")],
    ["billing", "Plan and billing", can("billing.manage") || can("company.manage")],
    ["settings", "Company settings", can("company.manage")],
    ["platform", "All companies", me.user.isPlatformAdmin],
  ];
  const initial = new URLSearchParams(location.search).get("view") as View | null;
  const [view, setViewState] = useState<View>(initial && views.some((x) => x[0] === initial && x[2]) ? initial : "inbox");
  const setView = (k: View) => {
    setViewState(k);
    history.replaceState(null, "", k === "inbox" ? "/" : `/?view=${k}`);
  };
  const title = views.find((x) => x[0] === view)?.[1];

  async function switchCompany(id: string) {
    await api("POST", "/api/auth/switch-company", { companyId: id });
    reload();
  }

  return (
    <div className="app">
      <nav>
        <div className="brand">ClientLine</div>
        <div className="co">
          <b>{me.company.name}</b>
          <span>{me.pack.name} · {me.role}</span>
          {me.companies.length > 1 && (
            <select aria-label="Switch company" value={me.company.id} onChange={(e) => switchCompany(e.target.value)}>
              {me.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
        </div>
        {views.filter((x) => x[2]).map(([k, label]) => (
          <button key={k} className={`nv${view === k ? " on" : ""}`} onClick={() => setView(k)}>{label}</button>
        ))}
        <div className="foot">
          Plan: <b>{me.plan.name}</b>{me.company.plan === "trial" && ` until ${me.company.trial_ends_at?.slice(0, 10)}`}
          <br />{me.user.fullName} · <button onClick={() => api("POST", "/api/auth/logout").then(reload)}>Sign out</button>
        </div>
      </nav>
      <main>
        <header><h1>{title}</h1></header>
        {!me.billingActive && (
          <div className="banner">
            {me.planStatus === "trialing" ? "Your free trial has ended." : "Your plan is inactive."} Your data is safe and visible, but sending is paused.{" "}
            {view !== "billing" && can("billing.manage") && <button onClick={() => setView("billing")}>Choose a plan</button>}
          </div>
        )}
        <div className="view">
          {view === "inbox" && <Inbox me={me} />}
          {view === "pipeline" && <Pipeline />}
          {view === "contacts" && <Contacts me={me} />}
          {view === "tasks" && <Tasks />}
          {view === "analytics" && <Analytics />}
          {view === "automations" && <Automations me={me} />}
          {view === "team" && <Team me={me} />}
          {view === "channels" && <Channels />}
          {view === "billing" && <Billing me={me} />}
          {view === "settings" && <Settings me={me} reload={reload} />}
          {view === "platform" && <Platform />}
        </div>
      </main>
    </div>
  );
}

/* ---------------- Inbox ---------------- */

const TICKS: Record<string, string> = { queued: "🕓", sent: "✓", delivered: "✓✓", read: "✓✓", failed: "⚠", received: "" };

function Inbox({ me }: { me: Me }) {
  const [dept, setDept] = useState("");
  const [mine, setMine] = useState(false);
  const [q, setQ] = useState("");
  const [list, reloadList] = useLoad<{ conversations: any[] }>(`/api/inbox/conversations?department=${dept}&mine=${mine ? 1 : 0}&q=${encodeURIComponent(q)}`, [dept, mine, q]);
  const [depts] = useLoad<{ departments: any[] }>("/api/departments");
  const [members] = useLoad<{ members: any[] }>("/api/members");
  const [templates] = useLoad<{ templates: any[] }>("/api/channels/templates");
  const [sel, setSel] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<any[]>([]);
  const [text, setText] = useState("");
  const [aiText, setAiText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [insight, setInsight] = useState<any>(null);
  const [tpl, setTpl] = useState<{ name: string; params: string[] } | null>(null);
  const convo = list?.conversations.find((c) => c.id === sel);
  const canSend = me.capabilities.includes("messages.send");

  const loadMsgs = useCallback(() => {
    if (sel) api("GET", `/api/inbox/conversations/${sel}/messages`).then((d) => setMsgs(d.messages));
  }, [sel]);
  useEffect(loadMsgs, [loadMsgs]);
  useEffect(() => {
    setInsight(null);
    setTpl(null);
    setError("");
  }, [sel]);
  useEffect(() => {
    const t = setInterval(() => { reloadList(); loadMsgs(); }, 6000);
    return () => clearInterval(t);
  }, [reloadList, loadMsgs]);

  async function run<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
    setError("");
    setBusy(label);
    try {
      return await fn();
    } catch (e: any) {
      setError(e.message);
      if (e.data?.templateRequired) setTpl({ name: "", params: [] });
    } finally {
      setBusy("");
    }
  }
  async function send(kind: "reply" | "note") {
    if (!sel || !text.trim()) return;
    const ok = await run(kind, () => api("POST", `/api/inbox/conversations/${sel}/${kind === "note" ? "notes" : "messages"}`, { body: text, aiGenerated: kind === "reply" && aiText !== null && text === aiText }));
    if (ok) {
      setText("");
      setAiText(null);
      loadMsgs();
      reloadList();
    }
  }
  async function draft() {
    const r = await run("draft", () => api("POST", `/api/inbox/conversations/${sel}/ai/draft`));
    if (r) {
      setText(r.draft);
      setAiText(r.draft);
    }
  }
  async function summary() {
    const r = await run("summary", () => api("POST", `/api/inbox/conversations/${sel}/ai/summary`));
    if (r) setInsight(r.insight);
  }
  async function sendTemplate() {
    if (!tpl?.name) return;
    const ok = await run("template", () => api("POST", `/api/inbox/conversations/${sel}/template`, tpl));
    if (ok) {
      setTpl(null);
      loadMsgs();
    }
  }
  async function assign(body: object) {
    await run("assign", () => api("POST", `/api/inbox/conversations/${sel}/assign`, body));
    reloadList();
  }
  async function simulate() {
    const phone = prompt("Client phone (+1...)", "+13055550123");
    const message = phone && prompt("Their message", "Hola, I'd like more information");
    if (!phone || !message) return;
    await api("POST", "/api/inbox/simulate-inbound", { phone, text: message });
    reloadList();
  }

  const lang = convo?.language === "es" ? "es" : "en";
  const tplOptions = (templates?.templates ?? []).filter((t) => t.language === lang || !templates?.templates.some((x) => x.name === t.name && x.language === lang));
  const chosen = tplOptions.find((t) => t.name === tpl?.name);

  return (
    <>
      {me.capabilities.includes("channels.manage") && (
        <p className="note">Testing without a phone? <button className="chip" onClick={simulate}>Simulate an incoming message</button></p>
      )}
      <div className={`inbox${sel ? " has-sel" : ""}`}>
        <div className="list">
          <div className="filters">
            <input aria-label="Search chats" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="filters">
            <select aria-label="Department" value={dept} onChange={(e) => setDept(e.target.value)}>
              <option value="">All my departments</option>
              {depts?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <button className={`chip${mine ? " wa" : ""}`} onClick={() => setMine(!mine)}>Mine</button>
          </div>
          {list?.conversations.length === 0 && <div className="empty">No conversations yet</div>}
          {list?.conversations.map((c) => (
            <button key={c.id} className={`conv${c.id === sel ? " on" : ""}`} onClick={() => setSel(c.id)}>
              <b>{c.contact_name}</b> {c.unread_count > 0 && <span className="chip wa">{c.unread_count}</span>}
              {c.lead_score !== null && c.lead_score !== undefined && <span className={`chip score${c.lead_score >= 70 ? " hot" : ""}`}>{c.lead_score}</span>}
              <p>{c.last_message_preview}</p>
              <span className="chip" style={{ background: c.department_color + "22", color: c.department_color }}>{c.department_name ?? "No department"}</span>{" "}
              {chip(c.preferred_channel)} {c.assigned_name && <span className="chip">{c.assigned_name}</span>}
            </button>
          ))}
        </div>
        <div className="thread">
          {!convo ? <div className="empty">Pick a conversation</div> : (
            <>
              <div className="th">
                <button className="chip back" onClick={() => setSel(null)} aria-label="Back to chats">◀</button>
                <b>{convo.contact_name}</b> <span className="note">{convo.phone_e164}</span>
                {convo.opted_out_at ? <span className="chip">Opted out</span> : <span className="note">{convo.whatsappWindowHoursLeft > 0 ? `WhatsApp window open ${convo.whatsappWindowHoursLeft} h` : "WhatsApp window closed"}</span>}
                <select aria-label="Department" value={convo.department_id ?? ""} onChange={(e) => assign({ departmentId: e.target.value })}>
                  {depts?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
                <select aria-label="Assigned to" value={convo.assigned_user_id ?? ""} onChange={(e) => assign({ userId: e.target.value || null })}>
                  <option value="">Unassigned</option>
                  {members?.members.filter((m) => m.is_active).map((m) => <option key={m.id} value={m.id}>{m.full_name}</option>)}
                </select>
                <button className="chip" onClick={() => assign({ status: "closed" })}>Close</button>
                <button className="chip" disabled={!!busy} onClick={summary}>{busy === "summary" ? "Thinking…" : "✨ Summary"}</button>
              </div>
              {insight && (
                <div className="insight">
                  <b>Lead score {insight.leadScore}</b> · {insight.sentiment}
                  <div>{insight.summary}</div>
                  {insight.nextStep && <div className="note">Next step: {insight.nextStep}</div>}
                </div>
              )}
              <div className="msgs">
                {msgs.map((m) => (
                  <div key={m.id} className={`m ${m.direction} ${m.channel}${m.status === "failed" ? " failed" : ""}`}>
                    {m.body}
                    <small>
                      {m.direction === "note" ? `Note${m.author_name ? ` · ${m.author_name}` : ""}` : m.channel === "sms" ? "SMS" : "WhatsApp"}
                      {m.ai_generated ? " · AI" : ""}
                      {m.author_name && m.direction === "outbound" ? ` · ${m.author_name}` : ""} · {m.created_at.slice(11, 16)}{" "}
                      {m.direction === "outbound" && <span className={`tick ${m.status}`} title={m.error || m.status}>{TICKS[m.status] ?? m.status}</span>}
                    </small>
                    {m.status === "failed" && m.error && <small className="err">{m.error}</small>}
                  </div>
                ))}
              </div>
              {tpl && canSend && (
                <div className="tplbox">
                  <label>Approved template
                    <select value={tpl.name} onChange={(e) => setTpl({ name: e.target.value, params: [] })}>
                      <option value="">Choose…</option>
                      {tplOptions.map((t) => <option key={t.id} value={t.name} disabled={t.status !== "approved"}>{t.name.replace(/_/g, " ")}{t.status !== "approved" ? ` (${t.status})` : ""}</option>)}
                    </select>
                  </label>
                  {chosen && <p className="note">{chosen.body}</p>}
                  {chosen && Array.from({ length: chosen.param_count }, (_, i) => (
                    <input key={i} aria-label={`Value ${i + 1}`} placeholder={`Value for {{${i + 1}}}`} value={tpl.params[i] ?? ""} onChange={(e) => { const p = [...tpl.params]; p[i] = e.target.value; setTpl({ ...tpl, params: p }); }} />
                  ))}
                  <div className="row"><button className="btn" disabled={!chosen || !!busy} onClick={sendTemplate}>Send template</button><button className="btn ghost" onClick={() => setTpl(null)}>Cancel</button></div>
                </div>
              )}
              <div className="comp">
                <textarea aria-label="Message" value={text} onChange={(e) => setText(e.target.value)} placeholder="Write a reply or an internal note" />
                {error && <div className="err">{error}</div>}
                <div className="row">
                  <button className="btn" disabled={!canSend || !!busy} onClick={() => send("reply")}>{busy === "reply" ? "Sending…" : "Send to client"}</button>
                  <button className="btn ghost" disabled={!!busy} onClick={() => send("note")}>Add internal note</button>
                  <button className="btn ghost" disabled={!canSend || !!busy} onClick={draft}>{busy === "draft" ? "Writing…" : "✨ AI draft"}</button>
                  <button className="btn ghost" disabled={!canSend} onClick={() => setTpl(tpl ? null : { name: "", params: [] })}>Template</button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

/* ---------------- Pipeline ---------------- */

function Pipeline() {
  const [data, reload] = useLoad<{ pipelines: any[] }>("/api/pipelines");
  const [pi, setPi] = useState(0);
  const p = data?.pipelines[pi];
  async function move(dealId: string, stageId: string) {
    await api("POST", `/api/deals/${dealId}/move`, { stageId });
    reload();
  }
  if (!p) return <div className="empty">Loading…</div>;
  return (
    <>
      <div className="row" style={{ marginBottom: 12 }}>
        {data!.pipelines.map((x, i) => <button key={x.id} className={`btn${i === pi ? "" : " ghost"}`} style={{ flex: "none" }} onClick={() => setPi(i)}>{x.name}</button>)}
      </div>
      <div className="board">
        {p.stages.map((s: any, si: number) => (
          <div className="col" key={s.id}>
            <h4>{s.name} <span className="note">{s.deals.length}</span></h4>
            {s.deals.map((d: any) => (
              <div className="dc" key={d.id}>
                <b>{d.title}</b>
                <div className="note">{d.contact_name} {d.value_cents ? `· $${(d.value_cents / 100).toLocaleString()}` : ""}</div>
                <div className="mv">
                  <button disabled={si === 0} onClick={() => move(d.id, p.stages[si - 1].id)} aria-label="Move back">◀</button>
                  <button disabled={si === p.stages.length - 1} onClick={() => move(d.id, p.stages[si + 1].id)} aria-label="Move forward">▶</button>
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
      <p className="note">Stages with a client message send it automatically, in the client's language, when a card moves in.</p>
    </>
  );
}

/* ---------------- Contacts ---------------- */

function Contacts({ me }: { me: Me }) {
  const [q, setQ] = useState("");
  const [data, reload] = useLoad<{ contacts: any[] }>(`/api/contacts?q=${encodeURIComponent(q)}`, [q]);
  const [pipes] = useLoad<{ pipelines: any[] }>("/api/pipelines");
  const types = me.pack.contactTypes as any[];
  const [type, setType] = useState(types[0].key);
  const [base, setBase] = useState({ fullName: "", phone: "", email: "", language: "en" });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const def = types.find((t) => t.key === type);
  const label = (x: any) => x.label.en;

  async function add(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      const { id } = await api("POST", "/api/contacts", { contactType: type, ...base, phone: base.phone || undefined, email: base.email || undefined, whatsappOptIn: !!base.phone, fields });
      const pipe = pipes?.pipelines.find((p) => (me.pack.pipelines as any[]).find((pp) => pp.key === p.pack_key)?.contactTypes.includes(type));
      if (pipe) await api("POST", "/api/deals", { pipelineId: pipe.id, contactId: id, title: base.fullName });
      setBase({ fullName: "", phone: "", email: "", language: "en" });
      setFields({});
      reload();
    } catch (err: any) {
      setError([err.message, ...(err.data?.issues ?? [])].join(". "));
    }
  }

  return (
    <>
      <form className="card" onSubmit={add}>
        <h3>Add {me.pack.vocabulary.contact.toLowerCase()}</h3>
        <div className="row">
          <label>Type<select value={type} onChange={(e) => { setType(e.target.value); setFields({}); }}>{types.map((t) => <option key={t.key} value={t.key}>{label(t)}</option>)}</select></label>
          <label>Full name<input required value={base.fullName} onChange={(e) => setBase({ ...base, fullName: e.target.value })} /></label>
          <label>Phone (WhatsApp or SMS)<input placeholder="+13055550100" value={base.phone} onChange={(e) => setBase({ ...base, phone: e.target.value })} /></label>
          <label>Email<input type="email" value={base.email} onChange={(e) => setBase({ ...base, email: e.target.value })} /></label>
          <label>Language<select value={base.language} onChange={(e) => setBase({ ...base, language: e.target.value })}><option value="en">English</option><option value="es">Español</option></select></label>
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          {def.fields.map((fd: any) => (
            <label key={fd.key}>{label(fd)}{fd.required ? " *" : ""}
              {fd.type === "select" ? (
                <select value={fields[fd.key] ?? ""} onChange={(e) => setFields({ ...fields, [fd.key]: e.target.value })}>
                  <option value="" />{fd.options.map((o: string) => <option key={o}>{o}</option>)}
                </select>
              ) : (
                <input type={fd.type === "date" ? "date" : "text"} value={fields[fd.key] ?? ""} onChange={(e) => setFields({ ...fields, [fd.key]: e.target.value })} />
              )}
            </label>
          ))}
        </div>
        {error && <p className="err">{error}</p>}
        <button className="btn" style={{ marginTop: 12 }}>Save</button>
      </form>
      <div className="card">
        <input placeholder="Search by name, phone or email" value={q} onChange={(e) => setQ(e.target.value)} />
        <table style={{ marginTop: 10 }}>
          <thead><tr><th>Name</th><th>Type</th><th>Phone</th><th>Channel</th><th>Source</th></tr></thead>
          <tbody>
            {data?.contacts.map((c) => (
              <tr key={c.id}><td>{c.full_name}</td><td>{label(types.find((t) => t.key === c.contact_type) ?? { label: { en: "Unsorted" } })}</td><td>{c.phone_e164}</td><td>{chip(c.preferred_channel)}</td><td>{c.source}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

/* ---------------- Team and departments ---------------- */

const ROLE_HELP: Record<string, string> = {
  owner: "Everything, including billing",
  admin: "Connect WhatsApp, manage team and departments",
  manager: "Sees every department, reassigns chats, reports",
  agent: "Chats in their departments and chats assigned to them",
  viewer: "Read-only in their departments",
};

function Team({ me }: { me: Me }) {
  const canManage = me.capabilities.includes("members.manage");
  const canDepts = me.capabilities.includes("departments.manage");
  const [members, reloadMembers] = useLoad<{ members: any[] }>("/api/members");
  const [depts, reloadDepts] = useLoad<{ departments: any[] }>("/api/departments");
  const [inv, setInv] = useState({ fullName: "", email: "", role: "agent", departmentIds: [] as string[] });
  const [newDept, setNewDept] = useState({ name: "", keywords: "" });
  const [msg, setMsg] = useState("");
  const deptName = useMemo(() => Object.fromEntries((depts?.departments ?? []).map((d) => [d.id, d.name])), [depts]);

  async function invite(e: FormEvent) {
    e.preventDefault();
    setMsg("");
    try {
      const r = await api("POST", "/api/members", inv);
      setMsg(r.temporaryPassword ? `Added. Share this temporary password with ${inv.fullName}: ${r.temporaryPassword}` : `Added ${inv.fullName}.`);
      setInv({ fullName: "", email: "", role: "agent", departmentIds: [] });
      reloadMembers();
    } catch (err: any) {
      setMsg(err.message);
    }
  }
  async function patch(userId: string, body: object) {
    try {
      await api("PATCH", `/api/members/${userId}`, body);
      reloadMembers();
    } catch (err: any) {
      setMsg(err.message);
    }
  }
  async function addDept(e: FormEvent) {
    e.preventDefault();
    try {
      await api("POST", "/api/departments", { name: newDept.name, routingKeywords: newDept.keywords.split(",").map((s) => s.trim()).filter(Boolean) });
      setNewDept({ name: "", keywords: "" });
      reloadDepts();
    } catch (err: any) {
      setMsg(err.message);
    }
  }
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  return (
    <>
      {msg && <div className="card"><b>{msg}</b></div>}
      <div className="card">
        <h3>Departments</h3>
        <table>
          <thead><tr><th>Department</th><th>Auto-routing words</th><th>People</th><th>Open chats</th></tr></thead>
          <tbody>
            {depts?.departments.map((d) => (
              <tr key={d.id}><td><span className="chip" style={{ background: d.color + "22", color: d.color }}>{d.name}</span>{d.is_default ? " (default)" : ""}</td><td className="note">{d.routing_keywords || "none"}</td><td>{d.member_count}</td><td>{d.open_conversations}</td></tr>
            ))}
          </tbody>
        </table>
        {canDepts && (
          <form className="row" style={{ marginTop: 12 }} onSubmit={addDept}>
            <label>New department<input required value={newDept.name} onChange={(e) => setNewDept({ ...newDept, name: e.target.value })} /></label>
            <label>Routing words (comma separated)<input value={newDept.keywords} onChange={(e) => setNewDept({ ...newDept, keywords: e.target.value })} /></label>
            <button className="btn" style={{ flex: "none" }}>Add department</button>
          </form>
        )}
      </div>
      <div className="card">
        <h3>Team</h3>
        <table>
          <thead><tr><th>Name</th><th>Role</th><th>Departments</th><th>Status</th></tr></thead>
          <tbody>
            {members?.members.map((m) => (
              <tr key={m.id}>
                <td>{m.full_name}<div className="note">{m.email}</div></td>
                <td>
                  {canManage && m.id !== me.user.id ? (
                    <select value={m.role} onChange={(e) => patch(m.id, { role: e.target.value })}>{Object.keys(ROLE_HELP).map((r) => <option key={r}>{r}</option>)}</select>
                  ) : m.role}
                </td>
                <td>
                  {canManage ? depts?.departments.map((d) => {
                    const cur = m.departments.find((x: any) => x.id === d.id);
                    return (
                      <label key={d.id} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <input type="checkbox" style={{ width: "auto" }} checked={!!cur} onChange={() => {
                          const next = cur ? m.departments.filter((x: any) => x.id !== d.id) : [...m.departments, { id: d.id, isLead: false }];
                          patch(m.id, { departments: next });
                        }} />
                        {d.name}
                        {cur && <button type="button" className="chip" onClick={() => patch(m.id, { departments: m.departments.map((x: any) => (x.id === d.id ? { ...x, isLead: !x.isLead } : x)) })}>{cur.isLead ? "Lead" : "Make lead"}</button>}
                      </label>
                    );
                  }) : m.departments.map((d: any) => deptName[d.id]).join(", ")}
                </td>
                <td>
                  {m.is_active ? "Active" : "Deactivated"}
                  {canManage && m.id !== me.user.id && <div><button className="chip" onClick={() => patch(m.id, { isActive: !m.is_active })}>{m.is_active ? "Deactivate" : "Reactivate"}</button></div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canManage && (
        <form className="card" onSubmit={invite}>
          <h3>Add an employee</h3>
          <div className="row">
            <label>Full name<input required value={inv.fullName} onChange={(e) => setInv({ ...inv, fullName: e.target.value })} /></label>
            <label>Email<input type="email" required value={inv.email} onChange={(e) => setInv({ ...inv, email: e.target.value })} /></label>
            <label>Role<select value={inv.role} onChange={(e) => setInv({ ...inv, role: e.target.value })}>{Object.keys(ROLE_HELP).filter((r) => r !== "owner" || me.role === "owner").map((r) => <option key={r}>{r}</option>)}</select></label>
          </div>
          <p className="note">{ROLE_HELP[inv.role]}</p>
          <div className="row">
            {depts?.departments.map((d) => (
              <label key={d.id} style={{ display: "flex", gap: 6, alignItems: "center", flex: "none" }}>
                <input type="checkbox" style={{ width: "auto" }} checked={inv.departmentIds.includes(d.id)} onChange={() => setInv({ ...inv, departmentIds: toggle(inv.departmentIds, d.id) })} />{d.name}
              </label>
            ))}
          </div>
          <button className="btn" style={{ marginTop: 12 }}>Add to team</button>
        </form>
      )}
    </>
  );
}

/* ---------------- Platform super-admin ---------------- */

function Platform() {
  const [data] = useLoad<{ companies: any[]; totals: any }>("/api/platform/companies");
  return (
    <>
    {data && (
      <div className="tiles">
        <div className="tile"><span>Companies</span><b>{data.totals.companies}</b></div>
        <div className="tile"><span>Paying</span><b>{data.totals.paying}</b></div>
        <div className="tile"><span>On trial</span><b>{data.totals.trialing}</b></div>
        <div className="tile"><span>Monthly revenue</span><b>${data.totals.mrrUsd.toLocaleString()}</b></div>
      </div>
    )}
    <div className="card">
      <table>
        <thead><tr><th>Company</th><th>Industry</th><th>Plan</th><th>Seats</th><th>Contacts</th><th>Numbers</th><th>Messages 30 days</th></tr></thead>
        <tbody>{data?.companies.map((c) => <tr key={c.id}><td>{c.name}</td><td>{c.industry}</td><td>{c.plan} · {c.plan_status}</td><td>{c.seats}</td><td>{c.contacts}</td><td>{c.channels}</td><td>{c.messages_30d}</td></tr>)}</tbody>
      </table>
    </div>
    </>
  );
}
