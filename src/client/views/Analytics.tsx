import { useState } from "react";
import { money, useLoad } from "../hooks.tsx";

function Tile({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="tile">
      <span>{label}</span>
      <b>{value}</b>
      {hint && <small>{hint}</small>}
    </div>
  );
}

const fmtMin = (m: number | null) => (m === null ? "–" : m < 60 ? `${Math.round(m)} min` : `${(m / 60).toFixed(1)} h`);

export function Analytics() {
  const [days, setDays] = useState(30);
  const [d] = useLoad<any>(`/api/analytics?days=${days}`, [days]);
  if (!d) return <div className="empty">Loading…</div>;
  const byDay = new Map<string, { inbound: number; outbound: number }>();
  for (const r of d.daily) {
    const v = byDay.get(r.day) ?? { inbound: 0, outbound: 0 };
    v[r.direction as "inbound" | "outbound"] += r.n;
    byDay.set(r.day, v);
  }
  const series = [...byDay.entries()];
  const peak = Math.max(1, ...series.map(([, v]) => Math.max(v.inbound, v.outbound)));
  const t = d.totals;
  return (
    <>
      <div className="row" style={{ marginBottom: 12 }}>
        {[7, 30, 90].map((n) => <button key={n} className={`btn${days === n ? "" : " ghost"}`} style={{ flex: "none" }} onClick={() => setDays(n)}>Last {n} days</button>)}
      </div>
      {d.insights.length > 0 && (
        <div className="card insights">
          <h3>What to do next</h3>
          <ul>{d.insights.map((i: string) => <li key={i}>{i}</li>)}</ul>
        </div>
      )}
      <div className="tiles">
        <Tile label="Messages in" value={t.inbound.toLocaleString()} />
        <Tile label="Messages out" value={t.outbound.toLocaleString()} hint={t.aiReplies ? `${t.aiReplies} by AI` : undefined} />
        <Tile label="New clients" value={t.newContacts} />
        <Tile label="Typical first reply" value={fmtMin(t.medianResponseMinutes)} />
        <Tile label="Delivered" value={t.deliveryRate === null ? "–" : `${t.deliveryRate}%`} />
        <Tile label="Won" value={money(t.wonValueCents)} hint={`${t.wonDeals} deals`} />
        <Tile label="Open pipeline" value={money(t.openPipelineValueCents)} />
      </div>
      <div className="card">
        <h3>Conversations per day</h3>
        {series.length === 0 ? <p className="note">No messages in this period yet.</p> : (
          <div className="bars" role="img" aria-label="Messages in and out per day">
            {series.map(([day, v]) => (
              <div key={day} className="bar" title={`${day}: ${v.inbound} in, ${v.outbound} out`}>
                <span className="in" style={{ height: `${(v.inbound / peak) * 100}%` }} />
                <span className="out" style={{ height: `${(v.outbound / peak) * 100}%` }} />
              </div>
            ))}
          </div>
        )}
        <p className="note"><span className="sw in" /> From clients <span className="sw out" /> From your team</p>
      </div>
      <div className="grid2">
        <div className="card">
          <h3>Departments</h3>
          <table>
            <thead><tr><th>Department</th><th>Open</th><th>Waiting</th><th>Over target</th></tr></thead>
            <tbody>{d.departments.map((x: any) => <tr key={x.id}><td>{x.name}</td><td>{x.open ?? 0}</td><td>{x.waiting ?? 0}</td><td className={x.over_sla ? "err" : ""}>{x.over_sla ?? 0}</td></tr>)}</tbody>
          </table>
        </div>
        <div className="card">
          <h3>Where clients come from</h3>
          <table><tbody>{d.sources.map((s: any) => <tr key={s.source}><td>{s.source}</td><td>{s.n}</td></tr>)}</tbody></table>
          {d.sources.length === 0 && <p className="note">No new clients in this period.</p>}
        </div>
      </div>
      <div className="card">
        <h3>Pipeline</h3>
        <table>
          <thead><tr><th>Pipeline</th><th>Stage</th><th>Deals</th><th>Value</th></tr></thead>
          <tbody>{d.pipeline.map((s: any, i: number) => <tr key={i}><td>{s.pipeline}</td><td>{s.stage}</td><td>{s.deals}</td><td>{money(s.value_cents)}</td></tr>)}</tbody>
        </table>
      </div>
      <div className="card">
        <h3>Team scorecards</h3>
        {d.team ? (
          <table>
            <thead><tr><th>Person</th><th>Messages sent</th><th>Replies to clients</th><th>Typical reply time</th></tr></thead>
            <tbody>{d.team.map((m: any) => <tr key={m.userId}><td>{m.name} <span className="note">{m.role}</span></td><td>{m.messagesSent}</td><td>{m.replies}</td><td>{fmtMin(m.medianResponseMinutes)}</td></tr>)}</tbody>
          </table>
        ) : <p className="note">Team scorecards come with the Pro plan.</p>}
      </div>
    </>
  );
}
