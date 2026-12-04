"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { TwoStepGate } from "@/components/realcalls/TwoStepGate";

// The Real calls screens. Calls load straight from the HIPAA box into this
// browser with a short-lived pass from SetMo; SetMo's servers never see them.
// Nothing here is cached or stored: real names are on screen only.

type Pass = { pass: string; apiUrl: string; expiresIn: number; role: "manager" | "staff"; offices: { id: string; name: string }[]; staff: { id: string; name: string; officeId: string }[] };
type Staff = { userId: string | null; firstName: string | null; how: string };
type Row = { callId: string; officeId: string | null; receivedAt: string; durationSeconds: number; direction: string; status: string; staff: Staff; callType: string | null; overall: number | null; booked: boolean | null; disposition: string | null; narrative: string | null };
type Grade = {
  overall: number; booked: boolean;
  skills: { key: string; name: string; score: number; reasoning: string }[];
  wins: string[]; misses: string[]; phrases: { from: string; to: string }[]; coaching: string | null; nextScenario: string | null; narrative: string | null;
  outcome: { disposition: string; leadStates: { state: string; evidence: string }[]; primaryBlocker: string; recoverable: boolean; nextAction: string | null; transcriptQuality: string };
};
type CallDetail = { call: Row & { grade: Grade | null; expiresAt: string | null }; transcript: { speaker: string; text: string }[] | null; namesShown: boolean };

const CALL_TYPE: Record<string, string> = { IMPLANT: "Implants", DENTURE: "Dentures", COSMETIC: "Cosmetic", ORTHO: "Ortho", WISDOM: "Wisdom teeth", GENERAL: "New patient" };
const words = (s: string | null) => (s ? s.replace(/_/g, " ") : "");
const when = (iso: string) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const mins = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const scoreClass = (v: number | null) => (v == null ? "" : v >= 4.3 ? "mint" : v < 3.7 ? "amber" : "");

/** The pass, refreshed before it runs out; "mfa" when two-step sign-in is needed first. */
function usePass() {
  const [state, setState] = useState<{ kind: "loading" } | { kind: "mfa" } | { kind: "error"; error: string } | { kind: "ready"; pass: Pass }>({ kind: "loading" });
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let alive = true;
    (async () => {
      const res = await fetch("/api/realcalls/pass", { cache: "no-store" });
      const j = await res.json().catch(() => ({}));
      if (!alive) return;
      if (res.ok) setState({ kind: "ready", pass: j as Pass });
      else if (j.needsMfa) setState({ kind: "mfa" });
      else setState({ kind: "error", error: j.error ?? "Real calls aren't available right now" });
    })();
    const t = setTimeout(() => setTick((x) => x + 1), 8 * 60_000); // passes last 10 minutes
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [tick]);
  return { state, reload };
}

async function boxFetch(p: Pass, path: string, init?: RequestInit) {
  const res = await fetch(`${p.apiUrl}${path}`, { ...init, cache: "no-store", headers: { ...(init?.headers ?? {}), authorization: `Bearer ${p.pass}`, ...(init?.body ? { "content-type": "application/json" } : {}) } });
  const j = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body: j };
}

export function RealCallsApp({ callId }: { callId?: string }) {
  const { state, reload } = usePass();
  if (state.kind === "loading") return <div className="card card-pad muted">Loading…</div>;
  if (state.kind === "mfa") return <TwoStepGate onDone={reload} />;
  if (state.kind === "error") return <div className="card card-pad muted">{state.error}</div>;
  return callId ? <CallView pass={state.pass} callId={callId} onExpired={reload} /> : <CallList pass={state.pass} onExpired={reload} />;
}

function CallList({ pass, onExpired }: { pass: Pass; onExpired: () => void }) {
  const [office, setOffice] = useState(pass.offices[0]?.id ?? "");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [all, setAll] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      const q = pass.role === "manager" ? `?officeId=${encodeURIComponent(office)}&limit=100` : "?limit=100";
      const r = await boxFetch(pass, `/v1/calls${q}`);
      if (!alive) return;
      if (r.status === 401) return onExpired();
      if (!r.ok) return setErr(r.body.error ?? "Couldn't load calls");
      setRows(r.body.items as Row[]);
    })();
    return () => {
      alive = false;
    };
  }, [office, pass, onExpired]);

  const shown = (rows ?? []).filter((r) => all || r.status === "graded");
  return (
    <div className="card rise" style={{ overflowX: "auto" }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", padding: "16px 22px", flexWrap: "wrap" }}>
        {pass.role === "manager" && pass.offices.length > 1 && (
          <select className="input" value={office} onChange={(e) => setOffice(e.target.value)} style={{ maxWidth: 260 }}>
            {pass.offices.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        )}
        <label className="muted" style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show calls that weren&apos;t graded
        </label>
      </div>
      {err && <div className="card-pad muted">{err}</div>}
      {!err && rows === null && <div className="card-pad muted">Loading calls…</div>}
      {rows !== null && shown.length === 0 && <div className="card-pad muted" style={{ fontSize: 14 }}>No real calls here yet.</div>}
      {shown.map((r, i) => (
        <Link key={r.callId} href={`/realcalls/${r.callId}`} className="tt-row" style={{ display: "grid", gridTemplateColumns: "1.1fr 1fr .9fr 1.8fr 60px", gap: 14, alignItems: "center", padding: "13px 22px", borderTop: i ? "1px solid var(--line-soft)" : "1px solid var(--line)" }}>
          <div>
            <div style={{ fontWeight: 600, fontSize: 14 }}>{when(r.receivedAt)}</div>
            <div className="muted" style={{ fontSize: 12 }}>{words(r.direction)} · {mins(r.durationSeconds)}</div>
          </div>
          <div style={{ fontSize: 13.5 }}>{r.staff.firstName ?? <span style={{ color: "var(--amber)" }}>Who took this call?</span>}</div>
          <div className="muted" style={{ fontSize: 13 }}>{r.callType ? CALL_TYPE[r.callType] ?? r.callType : words(r.status)}</div>
          <div className="muted" style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.narrative ?? words(r.disposition)}</div>
          <span className={"chip " + scoreClass(r.overall)} style={{ justifySelf: "end", padding: "2px 9px", fontWeight: 800 }}>{r.overall != null ? r.overall.toFixed(1) : "—"}</span>
        </Link>
      ))}
    </div>
  );
}

function CallView({ pass, callId, onExpired }: { pass: Pass; callId: string; onExpired: () => void }) {
  const [d, setD] = useState<CallDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [assignTo, setAssignTo] = useState("");
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let alive = true;
    (async () => {
      const r = await boxFetch(pass, `/v1/calls/${encodeURIComponent(callId)}`);
      if (!alive) return;
      if (r.status === 401) return onExpired();
      if (!r.ok) return setErr(r.body.error ?? "Couldn't load this call");
      setD(r.body as CallDetail);
    })();
    return () => {
      alive = false;
    };
  }, [callId, pass, onExpired, version]);

  async function assign() {
    const r = await boxFetch(pass, `/v1/calls/${encodeURIComponent(callId)}/assign`, { method: "POST", body: JSON.stringify({ staffUserId: assignTo || null }) });
    if (!r.ok) return setErr(r.body.error ?? "Couldn't save that");
    setVersion((v) => v + 1);
  }

  if (err) return <div className="card card-pad muted">{err}</div>;
  if (!d) return <div className="card card-pad muted">Loading the call…</div>;
  const c = d.call;
  const g = c.grade;
  const team = pass.staff.filter((s) => s.officeId === c.officeId);
  return (
    <div style={{ display: "grid", gap: 18 }}>
      <div className="card card-pad">
        <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div>
            <h3 style={{ fontSize: 18 }}>{c.callType ? CALL_TYPE[c.callType] ?? c.callType : "Call"} · {when(c.receivedAt)}</h3>
            <p className="muted" style={{ fontSize: 13 }}>{words(c.direction)} · {mins(c.durationSeconds)} · {c.staff.firstName ?? "staff member not known"}{g ? ` · ${words(g.outcome.disposition)}` : ""}</p>
          </div>
          {g && <span className={"chip " + scoreClass(g.overall)} style={{ fontSize: 18, fontWeight: 900, padding: "6px 14px", alignSelf: "center" }}>{g.overall.toFixed(1)}</span>}
        </div>
        <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>
          {d.transcript ? (d.namesShown ? "Real names are shown on your screen only." : "Personal details are shown as labels.") : "The transcript has been deleted; notes say “the caller”."}
          {c.expiresAt && d.transcript ? ` Kept until ${new Date(c.expiresAt).toLocaleDateString()}.` : ""}
        </p>
        {pass.role === "manager" && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 10, flexWrap: "wrap" }}>
            <span className="muted" style={{ fontSize: 12.5 }}>{c.staff.userId ? "Taken by:" : "Who took this call?"}</span>
            <select className="input" value={assignTo} onChange={(e) => setAssignTo(e.target.value)} style={{ maxWidth: 220 }}>
              <option value="">{c.staff.firstName ?? "Choose someone"}</option>
              {team.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <button className="btn btn-ghost" onClick={assign} disabled={!assignTo} style={{ padding: "6px 12px", fontSize: 13 }}>Save</button>
          </div>
        )}
      </div>

      {g && (
        <div className="grid g-2" style={{ gap: 18 }}>
          <div className="card card-pad">
            <h3 style={{ fontSize: 16, marginBottom: 10 }}>Skills</h3>
            {g.skills.map((s) => (
              <div key={s.key} style={{ padding: "8px 0", borderTop: "1px solid var(--line-soft)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 600, fontSize: 13.5 }}><span>{s.name}</span><span>{s.score.toFixed(1)}</span></div>
                <div className="muted" style={{ fontSize: 12.5 }}>{s.reasoning}</div>
              </div>
            ))}
          </div>
          <div className="card card-pad" style={{ display: "grid", gap: 12, alignContent: "start" }}>
            {g.narrative && <p style={{ fontWeight: 600 }}>{g.narrative}</p>}
            <div><b style={{ fontSize: 13 }}>What went well</b>{g.wins.map((w, i) => <p key={i} className="muted" style={{ fontSize: 13 }}>• {w}</p>)}</div>
            <div><b style={{ fontSize: 13 }}>To work on</b>{g.misses.map((w, i) => <p key={i} className="muted" style={{ fontSize: 13 }}>• {w}</p>)}</div>
            {g.phrases.length > 0 && (
              <div><b style={{ fontSize: 13 }}>Stronger lines</b>{g.phrases.map((p, i) => <p key={i} className="muted" style={{ fontSize: 13 }}>&ldquo;{p.from}&rdquo; → &ldquo;{p.to}&rdquo;</p>)}</div>
            )}
            {g.coaching && <div><b style={{ fontSize: 13 }}>Next time</b><p className="muted" style={{ fontSize: 13 }}>{g.coaching}</p></div>}
            {g.outcome.nextAction && <div><b style={{ fontSize: 13 }}>Next step for this caller</b><p className="muted" style={{ fontSize: 13 }}>{g.outcome.nextAction}</p></div>}
            {g.outcome.transcriptQuality === "poor" && <p style={{ fontSize: 12.5, color: "var(--amber)" }}>The transcript was hard to read, so these scores are rough.</p>}
          </div>
        </div>
      )}

      {d.transcript && (
        <div className="card card-pad">
          <h3 style={{ fontSize: 16, marginBottom: 10 }}>Transcript</h3>
          {d.transcript.map((t, i) => (
            <p key={i} style={{ fontSize: 13.5, padding: "5px 0" }}>
              <b style={{ color: t.speaker === "staff" ? "var(--purple-2)" : "var(--mint)" }}>{t.speaker === "staff" ? "Staff" : t.speaker === "caller" ? "Caller" : t.speaker}:</b> {t.text}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
