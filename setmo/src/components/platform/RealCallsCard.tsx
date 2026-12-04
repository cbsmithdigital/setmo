"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { RealCallAdmin } from "@/lib/realcalls";

// Platform → account → Real calls: the BAA record, settings, Calls API keys, the
// GHL webhook link and CallRail for one account. Keys and links show once; only
// hashes are kept. A CallRail API key goes straight to the box, never stored
// here. Saving syncs the box (once it's deployed).

const SERVICES: [string, string][] = [["IMPLANT", "Implants"], ["DENTURE", "Dentures"], ["COSMETIC", "Cosmetic"], ["ORTHO", "Ortho"], ["WISDOM", "Wisdom teeth"], ["GENERAL", "General / new patient"]];
const lab = { fontSize: 11.5, fontWeight: 700 as const, textTransform: "uppercase" as const, color: "var(--muted)", letterSpacing: ".02em", marginBottom: 5, display: "block" };
const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

async function act(body: object) {
  const res = await fetch("/api/platform/realcalls", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  return { ok: res.ok, ...j } as { ok: boolean; error?: string; key?: string; webhookUrl?: string; synced?: boolean; syncError?: string | null; callrail?: CallRailCheck };
}

type CallRailCheck = { connected: boolean; lastRunAt: string | null; lastStatus: string | null; lastCounts: Record<string, number> | null };

/** The box's last CallRail check, in words. */
const CHECK_WORDS: Record<string, string> = {
  ok: "working",
  partial: "some calls couldn't be fetched; they're tried again next hour",
  not_hipaa: "CallRail says this account isn't on a Healthcare plan, so nothing is pulled",
  key_refused: "CallRail stopped accepting the API key",
  account_not_found: "the API key can't see this account anymore",
  monthly_cap: "this month's limit is reached",
  off: "real calls are off for this account",
  not_connected: "not connected",
  error: "the last check failed; it tries again next hour",
};

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="chip"
      style={{ padding: "5px 12px", borderColor: on ? "var(--purple)" : "var(--line)", color: on ? "#fff" : "var(--muted)", background: on ? "rgba(139,92,246,.16)" : "var(--s2)" }}>
      {on ? "✓ " : ""}{children}
    </button>
  );
}

export function RealCallsCard({ accountId, data }: { accountId: string; data: RealCallAdmin }) {
  const router = useRouter();
  const s = data.settings;
  const [f, setF] = useState({
    baaSignedAt: s?.baaSignedAt ?? "",
    baaSignerName: s?.baaSignerName ?? "",
    baaSignerTitle: s?.baaSignerTitle ?? "",
    baaVersion: s?.baaVersion ?? "",
    enabled: s?.enabled ?? false,
    services: s?.services.length ? s.services : SERVICES.map(([k]) => k),
    keepDays: String(s?.keepDays ?? 30),
    namesOnScreen: s?.namesOnScreen ?? true,
    monthlyCap: s?.monthlyCap != null ? String(s.monthlyCap) : "",
    minSeconds: String(s?.minSeconds ?? 60),
    newCallersOnly: s?.newCallersOnly ?? false,
    lines: (s?.lines ?? []).join(", "),
    doctorNames: (s?.doctorNames ?? []).join(", "),
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [once, setOnce] = useState<{ label: string; value: string } | null>(null);
  const [keyLabel, setKeyLabel] = useState("");
  const [cr, setCr] = useState({ accountId: "", apiKey: "" });
  const [crMap, setCrMap] = useState<Record<string, string>>(data.callrail?.offices ?? {});
  const [crCheck, setCrCheck] = useState<CallRailCheck | null>(null);

  const report = (r: Awaited<ReturnType<typeof act>>, done: string) => {
    if (!r.ok) return setMsg({ kind: "err", text: r.error ?? "Couldn't save that" });
    setMsg({ kind: r.synced ? "ok" : "err", text: r.synced ? `${done} Synced to the real-call service.` : `${done} ${r.syncError ?? ""}`.trim() });
    router.refresh();
  };

  async function save() {
    setBusy(true);
    setMsg(null);
    const r = await act({
      action: "save",
      accountId,
      settings: {
        baaSignedAt: f.baaSignedAt || null,
        baaSignerName: f.baaSignerName.trim() || null,
        baaSignerTitle: f.baaSignerTitle.trim() || null,
        baaVersion: f.baaVersion.trim() || null,
        enabled: f.enabled,
        services: f.services,
        keepDays: Math.min(60, Math.max(7, Number(f.keepDays) || 30)),
        namesOnScreen: f.namesOnScreen,
        monthlyCap: f.monthlyCap.trim() ? Math.max(0, Math.round(Number(f.monthlyCap))) : null,
        minSeconds: Math.max(0, Math.round(Number(f.minSeconds) || 0)),
        newCallersOnly: f.newCallersOnly,
        lines: list(f.lines),
        doctorNames: list(f.doctorNames),
      },
    });
    setBusy(false);
    report(r, "Saved.");
  }

  async function newKey() {
    if (!window.confirm("Make a new Calls API key? It's shown once; copy it before closing.")) return;
    const r = await act({ action: "create_key", accountId, label: keyLabel.trim() || "Calls API" });
    if (r.ok && r.key) setOnce({ label: "New Calls API key (shown once)", value: r.key });
    setKeyLabel("");
    report(r, "Key made.");
  }

  async function newWebhook() {
    if (data.ghlLinkSet && !window.confirm("Make a new GHL webhook link? The old link stops working.")) return;
    const r = await act({ action: "new_ghl_webhook", accountId });
    if (r.ok && r.webhookUrl) setOnce({ label: "GHL webhook link (shown once; paste it into the GHL workflow)", value: r.webhookUrl });
    report(r, "Webhook link made.");
  }

  async function connectCallRail() {
    setBusy(true);
    setMsg(null);
    const r = await act({ action: "callrail_connect", accountId, callrailAccountId: cr.accountId.trim(), apiKey: cr.apiKey.trim() });
    setBusy(false);
    if (r.ok) setCr({ accountId: "", apiKey: "" }); // the key isn't kept on this page either
    report(r, "CallRail connected.");
  }

  async function checkCallRail() {
    const r = await act({ action: "callrail_refresh", accountId });
    if (r.ok && r.callrail) setCrCheck(r.callrail);
    report(r, "Checked.");
  }

  return (
    <div className="card card-pad rise" style={{ marginBottom: 18 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
        <h3 style={{ fontSize: 18 }}>Real calls</h3>
        <span className="muted" style={{ fontSize: 12 }}>
          {!data.connected ? "The real-call service isn't connected yet: settings save here and sync once it's deployed." : data.lastSyncError ? `Last sync failed: ${data.lastSyncError}` : data.lastSyncedAt ? `Synced ${new Date(data.lastSyncedAt).toLocaleString()}` : "Not synced yet"}
        </span>
      </div>
      <p className="muted" style={{ fontSize: 12.5, margin: "4px 0 14px" }}>Grading of real patient calls runs in the HIPAA box, never in SetMo. Nothing is processed until the signed BAA is recorded and real calls are on. {data.offices} location{data.offices === 1 ? "" : "s"}{data.ghlOffices ? `, ${data.ghlOffices} connected to GHL` : ""}.</p>

      <div className="grid g-4" style={{ gap: 12, marginBottom: 12 }}>
        <label><span style={lab}>BAA signed on</span><input className="input" type="date" value={f.baaSignedAt} onChange={(e) => setF({ ...f, baaSignedAt: e.target.value })} /></label>
        <label><span style={lab}>Signed by</span><input className="input" value={f.baaSignerName} onChange={(e) => setF({ ...f, baaSignerName: e.target.value })} placeholder="Full name" /></label>
        <label><span style={lab}>Their title</span><input className="input" value={f.baaSignerTitle} onChange={(e) => setF({ ...f, baaSignerTitle: e.target.value })} placeholder="e.g. Owner" /></label>
        <label><span style={lab}>BAA version</span><input className="input" value={f.baaVersion} onChange={(e) => setF({ ...f, baaVersion: e.target.value })} placeholder="e.g. 2026-12" /></label>
      </div>

      <span style={lab}>Call types</span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
        {SERVICES.map(([k, label]) => (
          <Chip key={k} on={f.services.includes(k)} onClick={() => setF({ ...f, services: f.services.includes(k) ? f.services.filter((x) => x !== k) : [...f.services, k] })}>{label}</Chip>
        ))}
      </div>

      <div className="grid g-4" style={{ gap: 12, marginBottom: 12 }}>
        <label><span style={lab}>Keep transcripts (days, 7-60)</span><input className="input" inputMode="numeric" value={f.keepDays} onChange={(e) => setF({ ...f, keepDays: e.target.value })} /></label>
        <label><span style={lab}>Graded calls a month (blank: no cap)</span><input className="input" inputMode="numeric" value={f.monthlyCap} onChange={(e) => setF({ ...f, monthlyCap: e.target.value })} /></label>
        <label><span style={lab}>Shortest call graded (seconds)</span><input className="input" inputMode="numeric" value={f.minSeconds} onChange={(e) => setF({ ...f, minSeconds: e.target.value })} /></label>
        <label><span style={lab}>Only these lines (comma-separated)</span><input className="input" value={f.lines} onChange={(e) => setF({ ...f, lines: e.target.value })} placeholder="All lines" /></label>
      </div>
      <label style={{ display: "block", marginBottom: 12 }}><span style={lab}>Doctors (left unmasked, comma-separated)</span><input className="input" value={f.doctorNames} onChange={(e) => setF({ ...f, doctorNames: e.target.value })} placeholder="e.g. Dr. Anita Patel" /></label>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
        <Chip on={f.namesOnScreen} onClick={() => setF({ ...f, namesOnScreen: !f.namesOnScreen })}>Real names on screen during the window</Chip>
        <Chip on={f.newCallersOnly} onClick={() => setF({ ...f, newCallersOnly: !f.newCallersOnly })}>New callers only</Chip>
        <Chip on={f.enabled} onClick={() => setF({ ...f, enabled: !f.enabled })}>Real calls on</Chip>
      </div>

      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 16 }}>
        <button className="btn btn-primary" onClick={save} disabled={busy} style={{ padding: "8px 16px", fontSize: 13 }}>{busy ? "Saving…" : "Save"}</button>
        {msg && <span style={{ fontSize: 12.5, color: msg.kind === "ok" ? "var(--mint)" : "var(--amber)" }}>{msg.text}</span>}
      </div>

      {once && (
        <div style={{ border: "1px solid var(--amber)", borderRadius: 10, padding: 12, marginBottom: 14 }}>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>{once.label}</div>
          <code style={{ fontSize: 12, wordBreak: "break-all" }}>{once.value}</code>
          <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
            <button className="btn btn-ghost" style={{ padding: "5px 10px", fontSize: 12 }} onClick={() => navigator.clipboard.writeText(once.value)}>Copy</button>
            <button className="btn btn-ghost" style={{ padding: "5px 10px", fontSize: 12 }} onClick={() => setOnce(null)}>I&apos;ve copied it</button>
          </div>
        </div>
      )}

      {s && (
        <div style={{ display: "grid", gap: 14 }}>
          <div>
            <span style={lab}>Calls API keys</span>
            {data.keys.length === 0 && <p className="muted" style={{ fontSize: 12.5, marginBottom: 8 }}>None yet. A key lets the practice&apos;s phone system or integrator send calls.</p>}
            {data.keys.map((k) => (
              <div key={k.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "6px 0", borderTop: "1px solid var(--line-soft)", fontSize: 13 }}>
                <span>{k.label} <span className="muted">· …{k.lastFour} · {new Date(k.createdAt).toLocaleDateString()}{k.revokedAt ? " · revoked" : ""}</span></span>
                {!k.revokedAt && (
                  <button className="btn btn-ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={async () => window.confirm(`Revoke "${k.label}"? Calls sent with it stop being accepted.`) && report(await act({ action: "revoke_key", accountId, keyId: k.id }), "Revoked.")}>Revoke</button>
                )}
              </div>
            ))}
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <input className="input" value={keyLabel} onChange={(e) => setKeyLabel(e.target.value)} placeholder="Label, e.g. CallRail bridge" style={{ maxWidth: 260 }} />
              <button className="btn btn-ghost" onClick={newKey} style={{ padding: "7px 12px", fontSize: 13 }}>New key</button>
            </div>
          </div>
          <div>
            <span style={lab}>GHL</span>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <span className="muted" style={{ fontSize: 12.5 }}>{data.ghlLinkSet ? "A webhook link is set." : "No webhook link yet."} Calls from GHL locations connected to this account&apos;s practices go to the box.</span>
              <button className="btn btn-ghost" onClick={newWebhook} style={{ padding: "7px 12px", fontSize: 13 }}>{data.ghlLinkSet ? "New link" : "Make the link"}</button>
            </div>
          </div>
          <div>
            <span style={lab}>CallRail</span>
            {!data.callrail ? (
              <>
                <p className="muted" style={{ fontSize: 12.5, marginBottom: 8 }}>
                  The box checks the practice&apos;s CallRail account every hour and grades answered, recorded calls. CallRail must be on a Healthcare plan with its BAA signed, and
                  recording turned on. Ask the practice for their 9-digit account number and a read-only API key from a CallRail user made for this.
                </p>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <input className="input" value={cr.accountId} onChange={(e) => setCr({ ...cr, accountId: e.target.value })} placeholder="Account number" inputMode="numeric" style={{ maxWidth: 170 }} />
                  <input className="input" type="password" autoComplete="off" value={cr.apiKey} onChange={(e) => setCr({ ...cr, apiKey: e.target.value })} placeholder="API key" style={{ maxWidth: 300 }} />
                  <button className="btn btn-ghost" onClick={connectCallRail} disabled={busy || !cr.accountId.trim() || cr.apiKey.trim().length < 16} style={{ padding: "7px 12px", fontSize: 13 }}>
                    {busy ? "Checking…" : "Connect"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="muted" style={{ fontSize: 12.5, marginBottom: 8 }}>
                  Connected to CallRail account {data.callrail.accountId} with the key ending {data.callrail.last4}, since {new Date(data.callrail.connectedAt).toLocaleDateString()}. Calls are
                  checked every hour.
                  {crCheck &&
                    (crCheck.lastRunAt
                      ? ` Last check ${new Date(crCheck.lastRunAt).toLocaleString()}: ${CHECK_WORDS[crCheck.lastStatus ?? ""] ?? crCheck.lastStatus}${crCheck.lastCounts?.queued != null ? `, ${crCheck.lastCounts.queued} new call${crCheck.lastCounts.queued === 1 ? "" : "s"} fetched` : ""}${crCheck.lastCounts?.noOffice ? `, ${crCheck.lastCounts.noOffice} on a company that isn't matched to an office` : ""}.`
                      : " No check has run yet.")}
                </p>
                {data.callrail.companies.length > 0 && (
                  <div className="grid g-3" style={{ gap: 10, marginBottom: 8 }}>
                    {data.officeList.map((o) => (
                      <label key={o.id}>
                        <span style={lab}>{o.name}</span>
                        <select className="input" value={crMap[o.id] ?? ""} onChange={(e) => setCrMap({ ...crMap, [o.id]: e.target.value })}>
                          <option value="">No CallRail company</option>
                          {data.callrail!.companies.map((c) => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                )}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {data.callrail.companies.length > 0 && (
                    <button className="btn btn-ghost" style={{ padding: "7px 12px", fontSize: 13 }} onClick={async () => report(await act({ action: "callrail_offices", accountId, offices: Object.fromEntries(data.officeList.map((o) => [o.id, crMap[o.id] || null])) }), "Offices saved.")}>
                      Save offices
                    </button>
                  )}
                  <button className="btn btn-ghost" style={{ padding: "7px 12px", fontSize: 13 }} onClick={checkCallRail}>Check connection</button>
                  <button className="btn btn-ghost" style={{ padding: "7px 12px", fontSize: 13 }} onClick={async () => window.confirm("Disconnect CallRail? The box deletes the API key and stops checking for calls.") && report(await act({ action: "callrail_disconnect", accountId }), "Disconnected.")}>
                    Disconnect
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
