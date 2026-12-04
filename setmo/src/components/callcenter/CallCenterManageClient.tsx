"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/ui/Icon";
import { RoleEditor } from "@/components/callcenter/RoleEditor";

type Pod = { id: string; name: string };
type Office = { id: string; name: string; city: string | null; podId: string | null; podName: string };
type Manager = { id: string; name: string; email: string; role: string; status: string; podIds: string[]; officeIds: string[]; podName: string };
type Agent = { id: string; name: string; email: string; status: string; podId: string | null; podName: string; officeIds: string[] };
type Data = { name: string; pods: Pod[]; managers: Manager[]; agents: Agent[]; offices: Office[] };
type InviteRole = "SETTER" | "CALL_CENTER_MANAGER" | "CALL_CENTER_ADMIN";

async function post(url: string, body: object) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  return { ok: res.ok, ...j } as { ok: boolean; error?: string; previewLink?: string };
}

const lab = { fontSize: 11.5, fontWeight: 700 as const, textTransform: "uppercase" as const, color: "var(--muted)", letterSpacing: ".02em", marginBottom: 5, display: "block" };
function Msg({ m }: { m: { kind: "ok" | "err"; text: string } | null }) {
  if (!m) return null;
  return <p style={{ fontSize: 12.5, marginTop: 8, color: m.kind === "ok" ? "var(--mint)" : "var(--amber)", wordBreak: "break-all" }}>{m.text}</p>;
}
function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="chip"
      style={{ padding: "5px 12px", borderColor: on ? "var(--purple)" : "var(--line)", color: on ? "#fff" : "var(--muted)", background: on ? "rgba(139,92,246,.16)" : "var(--s2)" }}>
      {on ? "✓ " : ""}{children}
    </button>
  );
}

// `orgId` is set only when a PLATFORM_ADMIN manages a center from the platform
// console — it's passed through to each API call; senior admins omit it (their
// own org is derived server-side). `meId` hides "Change role" on the viewer's
// own row (nobody changes their own role).
export function CallCenterManageClient({ data, orgId, meId }: { data: Data; orgId?: string; meId?: string }) {
  const router = useRouter();
  const refresh = () => router.refresh();
  const scoped = (body: object) => (orgId ? { ...body, orgId } : body);

  // Add pod
  const [podName, setPodName] = useState("");
  const [podMsg, setPodMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  async function addPod() {
    const r = await post("/api/callcenter/pods", scoped({ name: podName }));
    setPodMsg(r.ok ? { kind: "ok", text: "Pod added" } : { kind: "err", text: r.error ?? "Failed" });
    if (r.ok) { setPodName(""); refresh(); }
  }

  // Add office
  const [off, setOff] = useState({ name: "", city: "", podId: data.pods[0]?.id ?? "" });
  const [offMsg, setOffMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  async function addOffice() {
    const r = await post("/api/callcenter/offices", scoped(off));
    setOffMsg(r.ok ? { kind: "ok", text: "Office added" } : { kind: "err", text: r.error ?? "Failed" });
    if (r.ok) { setOff({ name: "", city: "", podId: off.podId }); refresh(); }
  }

  // Invite: a phone agent (one pod + practices), a floor manager (one or more
  // pods) or a senior manager (the whole center).
  const firstPod = data.pods[0]?.id ?? "";
  const [inv, setInv] = useState<{ email: string; name: string; role: InviteRole; podId: string; podIds: string[]; officeIds: string[] }>({ email: "", name: "", role: "SETTER", podId: firstPod, podIds: firstPod ? [firstPod] : [], officeIds: [] });
  const [invMsg, setInvMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const podOffices = data.offices.filter((o) => o.podId === inv.podId);
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const inviteReady = Boolean(inv.email.trim()) && (inv.role === "CALL_CENTER_ADMIN" || (inv.role === "CALL_CENTER_MANAGER" ? inv.podIds.length > 0 : Boolean(inv.podId)));
  async function invite() {
    const base = { email: inv.email, name: inv.name, role: inv.role };
    const body = inv.role === "SETTER" ? { ...base, podId: inv.podId, officeIds: inv.officeIds } : inv.role === "CALL_CENTER_MANAGER" ? { ...base, podIds: inv.podIds } : base;
    const r = await post("/api/callcenter/members", scoped(body));
    if (r.ok) { setInvMsg({ kind: "ok", text: r.previewLink ? `Invited, but the email didn't go out — share this link: ${r.previewLink}` : "Invite sent" }); setInv({ ...inv, email: "", name: "", officeIds: [] }); refresh(); }
    else setInvMsg({ kind: "err", text: r.error ?? "Failed" });
  }

  // Change role: one person's editor open at a time.
  const [editing, setEditing] = useState<string | null>(null);
  const podLabel = (id: string | null) => data.pods.find((p) => p.id === id)?.name ?? "—";
  const editorOffices = data.offices.map((o) => ({ id: o.id, name: o.name, podId: o.podId }));
  const people = [
    ...data.managers.map((m) => ({
      id: m.id, name: m.name || m.email, email: m.email, status: m.status, role: m.role, podIds: m.podIds, officeIds: m.officeIds,
      sub: m.role === "CALL_CENTER_ADMIN" ? "Senior manager" : `Floor manager · ${m.podName || "no pod"}`,
    })),
    ...data.agents.map((a) => ({
      id: a.id, name: a.name || a.email, email: a.email, status: a.status, role: "SETTER", podIds: a.podId ? [a.podId] : [], officeIds: a.officeIds,
      sub: `Agent · ${podLabel(a.podId)} · ${a.officeIds.length} office${a.officeIds.length === 1 ? "" : "s"}`,
    })),
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      {/* Pods */}
      <div className="card card-pad">
        <h3 style={{ fontSize: 17, marginBottom: 12 }}>Pods</h3>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
          {data.pods.map((p) => <span key={p.id} className="chip" style={{ padding: "5px 12px" }}>{p.name}</span>)}
          {data.pods.length === 0 && <span className="muted" style={{ fontSize: 13 }}>No pods yet.</span>}
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
          <label><span style={lab}>New pod</span><input className="input" value={podName} onChange={(e) => setPodName(e.target.value)} placeholder="e.g. Pod North" style={{ width: 220 }} /></label>
          <button className="btn btn-ghost" onClick={addPod} disabled={!podName.trim()} style={{ padding: "9px 14px" }}>Add pod</button>
        </div>
        <Msg m={podMsg} />
      </div>

      {/* Invite */}
      <div className="card card-pad">
        <h3 style={{ fontSize: 17, marginBottom: 12 }}>Invite someone</h3>
        <div className="grid g-2" style={{ gap: 12, marginBottom: 12 }}>
          <label><span style={lab}>Email</span><input className="input" value={inv.email} onChange={(e) => setInv({ ...inv, email: e.target.value })} placeholder="name@example.com" /></label>
          <label><span style={lab}>Name</span><input className="input" value={inv.name} onChange={(e) => setInv({ ...inv, name: e.target.value })} placeholder="Full name" /></label>
          <label><span style={lab}>Role</span>
            <select className="input" value={inv.role} onChange={(e) => setInv({ ...inv, role: e.target.value as InviteRole, officeIds: [] })}>
              <option value="SETTER">Phone agent</option>
              <option value="CALL_CENTER_MANAGER">Floor manager</option>
              <option value="CALL_CENTER_ADMIN">Senior manager</option>
            </select>
          </label>
          {inv.role === "SETTER" && (
            <label><span style={lab}>Pod</span>
              <select className="input" value={inv.podId} onChange={(e) => setInv({ ...inv, podId: e.target.value, officeIds: [] })}>
                {data.pods.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          )}
          {inv.role === "CALL_CENTER_ADMIN" && (
            <p className="muted" style={{ fontSize: 12.5, alignSelf: "end" }}>Sees the whole center, manages the team, and handles billing.</p>
          )}
        </div>
        {inv.role === "CALL_CENTER_MANAGER" && (
          <div style={{ marginBottom: 12 }}>
            <span style={lab}>Pods they run</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {data.pods.map((p) => <Chip key={p.id} on={inv.podIds.includes(p.id)} onClick={() => setInv({ ...inv, podIds: toggle(inv.podIds, p.id) })}>{p.name}</Chip>)}
            </div>
          </div>
        )}
        {inv.role === "SETTER" && (
          <div style={{ marginBottom: 12 }}>
            <span style={lab}>Assigned offices (this pod)</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {podOffices.map((o) => <Chip key={o.id} on={inv.officeIds.includes(o.id)} onClick={() => setInv({ ...inv, officeIds: toggle(inv.officeIds, o.id) })}>{o.name}</Chip>)}
              {podOffices.length === 0 && <span className="muted" style={{ fontSize: 12.5 }}>Add an office to this pod first.</span>}
            </div>
          </div>
        )}
        <button className="btn btn-primary" onClick={invite} disabled={!inviteReady} style={{ padding: "9px 18px" }}><Icon name="team" size={15} /> Send invite</button>
        <Msg m={invMsg} />
      </div>

      {/* Served offices */}
      <div className="card card-pad">
        <h3 style={{ fontSize: 17, marginBottom: 12 }}>Served offices</h3>
        <div style={{ display: "flex", flexDirection: "column", marginBottom: 14 }}>
          {data.offices.map((o) => (
            <div key={o.id} style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderTop: "1px solid var(--line-soft)", fontSize: 13.5 }}>
              <span>{o.name}{o.city ? <span className="muted"> · {o.city}</span> : null}</span>
              <span className="muted">{o.podName}</span>
            </div>
          ))}
          {data.offices.length === 0 && <span className="muted" style={{ fontSize: 13 }}>No served offices yet.</span>}
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
          <label><span style={lab}>Practice name</span><input className="input" value={off.name} onChange={(e) => setOff({ ...off, name: e.target.value })} placeholder="e.g. Cedar Park Dental" style={{ width: 200 }} /></label>
          <label><span style={lab}>City</span><input className="input" value={off.city} onChange={(e) => setOff({ ...off, city: e.target.value })} style={{ width: 130 }} /></label>
          <label><span style={lab}>Pod</span><select className="input" value={off.podId} onChange={(e) => setOff({ ...off, podId: e.target.value })}>{data.pods.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <button className="btn btn-ghost" onClick={addOffice} disabled={!off.name.trim() || !off.podId} style={{ padding: "9px 14px" }}>Add office</button>
        </div>
        <Msg m={offMsg} />
      </div>

      {/* Roster + role changes */}
      <div className="card card-pad">
        <h3 style={{ fontSize: 17, marginBottom: 4 }}>Team</h3>
        <p className="muted" style={{ fontSize: 12.5, marginBottom: 12 }}>Change someone&apos;s role to promote them (phone agent to floor manager, floor manager to senior manager) or move them between pods.</p>
        {people.length === 0 ? (
          <span className="muted" style={{ fontSize: 13 }}>No one invited yet.</span>
        ) : (
          <div style={{ display: "flex", flexDirection: "column" }}>
            {people.map((p) => (
              <div key={p.id} style={{ borderTop: "1px solid var(--line-soft)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "9px 0", fontSize: 13.5, flexWrap: "wrap" }}>
                  <div style={{ minWidth: 0 }}><b>{p.name}</b> <span className="muted">· {p.email}</span></div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span className="muted" style={{ fontSize: 12 }}>{p.sub}{p.status !== "ACTIVE" ? ` · ${p.status.toLowerCase()}` : ""}</span>
                    {p.id !== meId && p.status !== "DISABLED" && (
                      <button className="btn btn-ghost" onClick={() => setEditing(editing === p.id ? null : p.id)} style={{ padding: "4px 10px", fontSize: 12 }}>
                        {editing === p.id ? "Close" : "Change role"}
                      </button>
                    )}
                  </div>
                </div>
                {editing === p.id && (
                  <RoleEditor person={{ id: p.id, name: p.name, role: p.role, podIds: p.podIds, officeIds: p.officeIds }} pods={data.pods} offices={editorOffices} orgId={orgId} onClose={() => setEditing(null)} />
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
