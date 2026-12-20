import { useState, type FormEvent } from "react";
import { api, type Me } from "../api.ts";
import { useLoad } from "../hooks.tsx";

export function Tasks() {
  const [done, setDone] = useState(false);
  const [data, reload] = useLoad<{ tasks: any[] }>(`/api/tasks?done=${done ? 1 : 0}`, [done]);
  const [title, setTitle] = useState("");
  const [due, setDue] = useState("");
  async function add(e: FormEvent) {
    e.preventDefault();
    await api("POST", "/api/tasks", { title, dueAt: due || undefined });
    setTitle("");
    setDue("");
    reload();
  }
  async function toggle(id: string, value: boolean) {
    await api("PATCH", `/api/tasks/${id}`, { done: value });
    reload();
  }
  return (
    <>
      <form className="card row" onSubmit={add}>
        <label>New task<input required value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Call back about the inspection" /></label>
        <label style={{ flex: "0 1 200px" }}>Due<input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
        <button className="btn" style={{ flex: "none" }}>Add task</button>
      </form>
      <div className="row" style={{ marginBottom: 12 }}>
        <button className={`btn${done ? " ghost" : ""}`} style={{ flex: "none" }} onClick={() => setDone(false)}>To do</button>
        <button className={`btn${done ? "" : " ghost"}`} style={{ flex: "none" }} onClick={() => setDone(true)}>Done</button>
      </div>
      <div className="card">
        {data?.tasks.length === 0 && <p className="note">Nothing here.</p>}
        <table>
          <tbody>
            {data?.tasks.map((t) => (
              <tr key={t.id}>
                <td style={{ width: 40 }}><input type="checkbox" aria-label="Done" checked={!!t.done_at} onChange={(e) => toggle(t.id, e.target.checked)} style={{ width: 20, height: 20 }} /></td>
                <td><b>{t.title}</b>{t.contact_name && <div className="note">{t.contact_name}</div>}</td>
                <td className="note">{t.source === "automation" ? "Automation" : ""}</td>
                <td className="note">{t.assigned_name ?? "Anyone"}</td>
                <td className={t.due_at && !t.done_at && t.due_at < new Date().toISOString() ? "err" : "note"}>{t.due_at?.slice(0, 10)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

const describeTrigger = (t: any) =>
  ({
    new_contact: "When a new client writes in",
    stage_entered: `When a deal enters "${String(t.stage).replace(/_/g, " ")}"`,
    no_reply: `When a client hasn't heard from us in ${t.hours} hours`,
    date_field: `${(t.daysBefore ?? []).join(", ")} days before ${String(t.field).replace(/_/g, " ")}`,
    keyword: `When a message mentions ${(t.words ?? []).join(", ")}`,
    record_changed: `When a ${t.recordType} ${t.field} changes`,
  })[t.type as string] ?? t.type;

export function Automations({ me }: { me: Me }) {
  const [data, reload] = useLoad<{ automations: any[] }>("/api/automations");
  const [error, setError] = useState("");
  const canManage = me.capabilities.includes("automations.manage");
  async function toggle(id: string, enabled: boolean) {
    setError("");
    try {
      await api("PATCH", `/api/automations/${id}`, { enabled });
      reload();
    } catch (e: any) {
      setError(e.message);
    }
  }
  return (
    <>
      {error && <p className="err card">{error}</p>}
      <p className="note">Ready-made for {me.pack.name.toLowerCase()} businesses. Messages that need details only a person knows become tasks instead of being sent.</p>
      {data?.automations.map((a) => (
        <div key={a.id} className="card auto">
          <div>
            <h3>{a.name}</h3>
            <p className="note">{a.description}</p>
            <p className="note"><b>{describeTrigger(a.trigger)}</b> · ran {a.runs} times</p>
          </div>
          <label className="switch">
            <input type="checkbox" disabled={!canManage} checked={a.enabled} onChange={(e) => toggle(a.id, e.target.checked)} />
            <span>{a.enabled ? "On" : "Off"}</span>
          </label>
        </div>
      ))}
    </>
  );
}

export function Settings({ me, reload }: { me: Me; reload: () => void }) {
  const c = me.company as any;
  const [f, setF] = useState({ name: c.name ?? "", timezone: c.timezone ?? "", defaultLanguage: c.default_language ?? "en", reviewLink: c.review_link ?? "", bookingLink: c.booking_link ?? "" });
  const [msg, setMsg] = useState("");
  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      await api("PATCH", "/api/company", f);
      setMsg("Saved");
      reload();
    } catch (err: any) {
      setMsg([err.message, ...(err.data?.issues ?? [])].join(". "));
    }
  }
  return (
    <form className="card" onSubmit={save}>
      <h3>Company</h3>
      <div className="row">
        <label>Company name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label>Time zone<input value={f.timezone} onChange={(e) => setF({ ...f, timezone: e.target.value })} placeholder="America/New_York" /></label>
        <label>Default language<select value={f.defaultLanguage} onChange={(e) => setF({ ...f, defaultLanguage: e.target.value })}><option value="en">English</option><option value="es">Español</option></select></label>
      </div>
      <div className="row" style={{ marginTop: 10 }}>
        <label>Review link (Google, Yelp…)<input value={f.reviewLink} onChange={(e) => setF({ ...f, reviewLink: e.target.value })} placeholder="https://g.page/r/…" /></label>
        <label>Booking link<input value={f.bookingLink} onChange={(e) => setF({ ...f, bookingLink: e.target.value })} placeholder="https://calendly.com/…" /></label>
      </div>
      <p className="note">Automations put these links in review requests and booking messages.</p>
      <button className="btn">Save</button> {msg && <span className="note">{msg}</span>}
    </form>
  );
}
