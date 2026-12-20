import { useState, type FormEvent } from "react";
import { api } from "../api.ts";
import { chip, useLoad } from "../hooks.tsx";

declare global {
  interface Window {
    FB?: any;
    fbAsyncInit?: () => void;
  }
}

interface Config {
  whatsapp: { ready: boolean; appId: string; configId: string; graphVersion: string };
  sms: { ready: boolean };
  webhookBase: string;
}

/** Load Meta's JavaScript SDK once. */
function loadFacebookSdk(appId: string, version: string): Promise<any> {
  if (window.FB) return Promise.resolve(window.FB);
  return new Promise((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: true, version });
      resolve(window.FB);
    };
    const s = document.createElement("script");
    s.src = "https://connect.facebook.net/en_US/sdk.js";
    s.async = true;
    s.defer = true;
    s.crossOrigin = "anonymous";
    s.onerror = () => reject(new Error("Could not load Meta's signup window. Check your connection or ad blocker."));
    document.body.appendChild(s);
  });
}

/**
 * Meta Embedded Signup: the admin logs in to Meta, picks or creates the company's WhatsApp
 * Business Account and verifies the number. Meta posts the account ids to this window and
 * returns a code; our server finishes the connection.
 */
function runEmbeddedSignup(cfg: Config["whatsapp"]): Promise<{ code: string; wabaId: string; phoneNumberId: string; businessId: string }> {
  return loadFacebookSdk(cfg.appId, cfg.graphVersion).then(
    (FB) =>
      new Promise((resolve, reject) => {
        let ids: { wabaId: string; phoneNumberId: string; businessId: string } | null = null;
        let code: string | null = null;
        const done = () => {
          if (ids && code) {
            window.removeEventListener("message", onMessage);
            resolve({ code, ...ids });
          }
        };
        const onMessage = (ev: MessageEvent) => {
          if (!/(^|\.)facebook\.com$/.test(new URL(ev.origin).hostname)) return;
          let data: any;
          try {
            data = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
          } catch {
            return;
          }
          if (data?.type !== "WA_EMBEDDED_SIGNUP") return;
          if (String(data.event).startsWith("FINISH") && data.data?.phone_number_id) {
            ids = { wabaId: String(data.data.waba_id), phoneNumberId: String(data.data.phone_number_id), businessId: String(data.data.business_id ?? "") };
            done();
          } else if (data.event === "CANCEL" || data.event === "ERROR") {
            window.removeEventListener("message", onMessage);
            reject(new Error(data.data?.error_message ?? "WhatsApp signup was closed before it finished"));
          }
        };
        window.addEventListener("message", onMessage);
        FB.login(
          (resp: any) => {
            if (resp.authResponse?.code) {
              code = resp.authResponse.code;
              done();
            } else if (!ids) {
              window.removeEventListener("message", onMessage);
              reject(new Error("WhatsApp signup was closed before it finished"));
            }
          },
          { config_id: cfg.configId, response_type: "code", override_default_response_type: true, extras: { setup: {} } },
        );
      }),
  );
}

export function Channels() {
  const [data, reload] = useLoad<{ channels: any[] }>("/api/channels");
  const [cfg] = useLoad<Config>("/api/channels/config");
  const [depts] = useLoad<{ departments: any[] }>("/api/departments");
  const [templates, reloadTemplates] = useLoad<{ templates: any[] }>("/api/channels/templates");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [sms, setSms] = useState({ provider: "twilio", phoneNumber: "", accountSid: "", authToken: "", apiKey: "", publicKey: "", label: "", defaultDepartmentId: "" });

  async function connectWhatsApp() {
    if (!cfg) return;
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const r = await runEmbeddedSignup(cfg.whatsapp);
      const res = await api("POST", "/api/channels/whatsapp/embedded-signup", r);
      setNotice(`Connected ${res.displayNumber} (${res.verifiedName}). Your message templates were sent to Meta for approval.`);
      reload();
      reloadTemplates();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function connectSms(e: FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    setBusy(true);
    const body =
      sms.provider === "twilio"
        ? { provider: "twilio", phoneNumber: sms.phoneNumber, accountSid: sms.accountSid, authToken: sms.authToken, label: sms.label }
        : { provider: "telnyx", phoneNumber: sms.phoneNumber, apiKey: sms.apiKey, publicKey: sms.publicKey, label: sms.label };
    try {
      const res = await api("POST", "/api/channels/sms", { ...body, defaultDepartmentId: sms.defaultDepartmentId || undefined });
      setNotice(sms.provider === "telnyx" ? `Connected. In Telnyx, set your messaging profile's webhook to ${res.webhookUrl}` : "Connected. We set the number's incoming-message webhook in Twilio for you.");
      setSms({ ...sms, phoneNumber: "", accountSid: "", authToken: "", apiKey: "", publicKey: "", label: "" });
      reload();
    } catch (err: any) {
      setError([err.message, ...(err.data?.issues ?? [])].join(". "));
    } finally {
      setBusy(false);
    }
  }

  async function update(id: string, body: object) {
    await api("PATCH", `/api/channels/${id}`, body).catch((e) => setError(e.message));
    reload();
  }
  async function disconnect(id: string) {
    if (!confirm("Disconnect this number? Clients will not be able to reach you on it here.")) return;
    await api("DELETE", `/api/channels/${id}`).catch((e) => setError(e.message));
    reload();
  }
  async function syncTemplates() {
    setError("");
    try {
      const r = await api("POST", "/api/channels/templates/sync");
      setNotice(`Templates updated from Meta (${r.synced}).`);
      reloadTemplates();
    } catch (e: any) {
      setError(e.message);
    }
  }

  const hasWhatsapp = data?.channels.some((c) => c.kind === "whatsapp");
  return (
    <>
      {error && <p className="err card">{error}</p>}
      {notice && <p className="ok card">{notice}</p>}
      <div className="card">
        <h3>Connected numbers</h3>
        {data?.channels.length === 0 && <p className="note">No numbers yet. Connect your WhatsApp Business number below; it takes about two minutes.</p>}
        <table>
          <tbody>
            {data?.channels.map((c) => (
              <tr key={c.id}>
                <td>{chip(c.kind)} <span className="note">{c.provider}</span></td>
                <td><b>{c.display_number}</b><br /><input aria-label="Label" defaultValue={c.label} placeholder="Label" onBlur={(e) => e.target.value !== c.label && update(c.id, { label: e.target.value })} /></td>
                <td>
                  <label>New chats go to
                    <select value={c.default_department_id ?? ""} onChange={(e) => update(c.id, { defaultDepartmentId: e.target.value || null })}>
                      <option value="">Route by keywords</option>
                      {depts?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </select>
                  </label>
                </td>
                <td>
                  <span className={`chip ${c.status === "active" ? "wa" : ""}`}>{c.status}</span>
                  {c.quality_rating && <span className="chip">Quality {c.quality_rating.toLowerCase()}</span>}
                  {c.last_error && <div className="note">Last error: {c.last_error}</div>}
                </td>
                <td><button className="btn ghost" onClick={() => disconnect(c.id)}>Disconnect</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h3>Connect WhatsApp</h3>
        <p className="note">You log in with Meta (Facebook), choose or create your company's WhatsApp Business Account, and verify your number with a code. Your number stays in your own Meta account.</p>
        <button className="btn" disabled={busy || !cfg?.whatsapp.ready} onClick={connectWhatsApp}>{busy ? "Connecting…" : "Connect WhatsApp with Meta"}</button>
        {cfg && !cfg.whatsapp.ready && <p className="note">WhatsApp connection is not switched on for this server yet.</p>}
      </div>

      <form className="card" onSubmit={connectSms}>
        <h3>Connect SMS</h3>
        <p className="note">Use a number from your own Twilio or Telnyx account. In the US, business texting needs A2P 10DLC registration in that account.</p>
        <div className="row">
          <label>Provider<select value={sms.provider} onChange={(e) => setSms({ ...sms, provider: e.target.value })}><option value="twilio">Twilio</option><option value="telnyx">Telnyx</option></select></label>
          <label>Number<input required placeholder="+13055550100" value={sms.phoneNumber} onChange={(e) => setSms({ ...sms, phoneNumber: e.target.value })} /></label>
          <label>Label<input placeholder="Office line" value={sms.label} onChange={(e) => setSms({ ...sms, label: e.target.value })} /></label>
          <label>Chats go to<select value={sms.defaultDepartmentId} onChange={(e) => setSms({ ...sms, defaultDepartmentId: e.target.value })}><option value="">Route by keywords</option>{depts?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          {sms.provider === "twilio" ? (
            <>
              <label>Account SID<input required autoComplete="off" placeholder="AC…" value={sms.accountSid} onChange={(e) => setSms({ ...sms, accountSid: e.target.value })} /></label>
              <label>Auth token<input required type="password" autoComplete="off" value={sms.authToken} onChange={(e) => setSms({ ...sms, authToken: e.target.value })} /></label>
            </>
          ) : (
            <>
              <label>API key<input required type="password" autoComplete="off" value={sms.apiKey} onChange={(e) => setSms({ ...sms, apiKey: e.target.value })} /></label>
              <label>Webhook public key<input required autoComplete="off" value={sms.publicKey} onChange={(e) => setSms({ ...sms, publicKey: e.target.value })} /></label>
            </>
          )}
        </div>
        <button className="btn" style={{ marginTop: 12 }} disabled={busy || !cfg?.sms.ready}>Connect SMS number</button>
        <p className="note">Keys are encrypted before they are stored and are never shown again.</p>
      </form>

      <div className="card">
        <div className="row" style={{ alignItems: "center" }}>
          <h3 style={{ margin: 0 }}>WhatsApp message templates</h3>
          <button className="btn ghost" style={{ flex: "none" }} disabled={!hasWhatsapp} onClick={syncTemplates}>Check approval status</button>
        </div>
        <p className="note">After 24 hours without a reply from a client, WhatsApp only allows approved templates. Yours come from your industry pack and are submitted when you connect.</p>
        <table>
          <thead><tr><th>Name</th><th>Language</th><th>Text</th><th>Status</th></tr></thead>
          <tbody>
            {templates?.templates.map((t) => (
              <tr key={t.id}><td>{t.name.replace(/_/g, " ")}</td><td>{t.language}</td><td>{t.body}</td><td><span className={`chip ${t.status === "approved" ? "wa" : ""}`}>{t.status}</span>{t.rejected_reason && <div className="note">{t.rejected_reason}</div>}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
