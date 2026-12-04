"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// Changing a call-center person's role and where they sit. Two shapes:
//  - RoleEditor: the full editor for a senior manager or SetMo staff (any role;
//    pods for a floor manager; one pod + practices for a phone agent);
//  - PromoteToFloorManager: a floor manager's one move, making a phone agent in
//    a pod they run a floor manager.
// The server (lib/callcenter-roles) enforces every rule; these just ask.

type CcRole = "SETTER" | "CALL_CENTER_MANAGER" | "CALL_CENTER_ADMIN";
type Pod = { id: string; name: string };
type Office = { id: string; name: string; podId: string | null };
export type RolePerson = { id: string; name: string; role: string; podIds: string[]; officeIds: string[] };

const LABEL: Record<CcRole, string> = { SETTER: "Phone agent", CALL_CENTER_MANAGER: "Floor manager", CALL_CENTER_ADMIN: "Senior manager" };
const HINT: Record<CcRole, string> = {
  SETTER: "Practices for the accounts below and sees their own scores and progress.",
  CALL_CENTER_MANAGER: "Coaches the agents in their pods and sees their calls and scores. Can still practice.",
  CALL_CENTER_ADMIN: "Sees the whole center, manages the team, and handles billing.",
};

const lab = { fontSize: 11.5, fontWeight: 700 as const, textTransform: "uppercase" as const, color: "var(--muted)", letterSpacing: ".02em", marginBottom: 6, display: "block" };

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="chip"
      style={{ padding: "5px 12px", borderColor: on ? "var(--purple)" : "var(--line)", color: on ? "#fff" : "var(--muted)", background: on ? "rgba(139,92,246,.16)" : "var(--s2)" }}>
      {on ? "✓ " : ""}{children}
    </button>
  );
}

async function postRole(personId: string, body: object) {
  const res = await fetch(`/api/callcenter/members/${personId}/role`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = (await res.json().catch(() => ({}))) as { error?: string; message?: string; changed?: boolean };
  return { ok: res.ok, ...j };
}

export function RoleEditor({ person, pods, offices, orgId, onClose, afterSave }: {
  person: RolePerson;
  pods: Pod[];
  offices: Office[];
  orgId?: string; // platform staff managing a center
  onClose: () => void;
  afterSave?: (role: CcRole) => void; // default: refresh the page
}) {
  const router = useRouter();
  const startPod = person.podIds[0] ?? pods[0]?.id ?? "";
  const officesFor = (podId: string) => {
    const inPod = offices.filter((o) => o.podId === podId).map((o) => o.id);
    const kept = person.officeIds.filter((id) => inPod.includes(id));
    return kept.length ? kept : inPod;
  };
  const [role, setRole] = useState<CcRole>(person.role as CcRole);
  const [mgrPods, setMgrPods] = useState<string[]>(person.podIds.length ? person.podIds : startPod ? [startPod] : []);
  const [agentPod, setAgentPod] = useState(startPod);
  const [agentOffices, setAgentOffices] = useState<string[]>(officesFor(startPod));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const podOffices = offices.filter((o) => o.podId === agentPod);
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const ready = role === "CALL_CENTER_ADMIN" || (role === "CALL_CENTER_MANAGER" ? mgrPods.length > 0 : Boolean(agentPod));

  async function save() {
    if (role !== person.role && !window.confirm(`Make ${person.name} a ${LABEL[role].toLowerCase()}?`)) return;
    const body = role === "CALL_CENTER_ADMIN" ? { role } : role === "CALL_CENTER_MANAGER" ? { role, podIds: mgrPods } : { role, podIds: [agentPod], officeIds: agentOffices };
    setBusy(true);
    setMsg(null);
    const r = await postRole(person.id, orgId ? { ...body, orgId } : body);
    setBusy(false);
    if (!r.ok) return setMsg({ kind: "err", text: r.error ?? "Couldn't save that change." });
    setMsg({ kind: "ok", text: r.message ?? "Saved." });
    if (r.changed) {
      if (afterSave) afterSave(role);
      else router.refresh();
    }
  }

  return (
    <div style={{ border: "1px solid var(--line-soft)", borderRadius: 12, padding: 14, margin: "4px 0 10px", background: "var(--s2)" }}>
      <span style={lab}>Role</span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 6 }}>
        {(Object.keys(LABEL) as CcRole[]).map((r) => (
          <Chip key={r} on={role === r} onClick={() => setRole(r)}>{LABEL[r]}{person.role === r ? " (now)" : ""}</Chip>
        ))}
      </div>
      <p className="muted" style={{ fontSize: 12.5, marginBottom: 12 }}>{HINT[role]}</p>

      {role === "CALL_CENTER_MANAGER" && (
        <div style={{ marginBottom: 12 }}>
          <span style={lab}>Pods they run</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {pods.map((p) => <Chip key={p.id} on={mgrPods.includes(p.id)} onClick={() => setMgrPods(toggle(mgrPods, p.id))}>{p.name}</Chip>)}
          </div>
        </div>
      )}

      {role === "SETTER" && (
        <div style={{ display: "grid", gap: 10, marginBottom: 12 }}>
          <label style={{ maxWidth: 260 }}>
            <span style={lab}>Pod</span>
            <select className="input" value={agentPod} onChange={(e) => { setAgentPod(e.target.value); setAgentOffices(officesFor(e.target.value)); }}>
              {pods.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <div>
            <span style={lab}>Practices they call for</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {podOffices.map((o) => <Chip key={o.id} on={agentOffices.includes(o.id)} onClick={() => setAgentOffices(toggle(agentOffices, o.id))}>{o.name}</Chip>)}
              {podOffices.length === 0 && <span className="muted" style={{ fontSize: 12.5 }}>This pod has no practices yet.</span>}
            </div>
          </div>
        </div>
      )}

      <p className="muted" style={{ fontSize: 12, marginBottom: 12 }}>Their practice history and scores stay with them. Their menu changes the next time they open a page.</p>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <button className="btn btn-primary" onClick={save} disabled={busy || !ready} style={{ padding: "8px 16px", fontSize: 13 }}>{busy ? "Saving…" : "Save"}</button>
        <button className="btn btn-ghost" onClick={onClose} style={{ padding: "8px 14px", fontSize: 13 }}>Close</button>
        {msg && <span style={{ fontSize: 12.5, color: msg.kind === "ok" ? "var(--mint)" : "var(--amber)" }}>{msg.text}</span>}
      </div>
    </div>
  );
}

/** A floor manager's move: make a phone agent in a pod they run a floor manager. */
export function PromoteToFloorManager({ person, podName }: { person: { id: string; name: string }; podName: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  async function promote() {
    if (!window.confirm(`Make ${person.name} a floor manager? They'll manage ${podName || "this pod"} with you and leave the agent lists. Their practice history stays with them.`)) return;
    setBusy(true);
    setMsg(null);
    const r = await postRole(person.id, { role: "CALL_CENTER_MANAGER" });
    setBusy(false);
    if (!r.ok) return setMsg({ kind: "err", text: r.error ?? "Couldn't make that change." });
    setMsg({ kind: "ok", text: r.message ?? "Done." });
  }

  if (msg?.kind === "ok") {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <span style={{ fontSize: 13, color: "var(--mint)" }}>{msg.text}</span>
        <button className="btn btn-ghost" onClick={() => router.push("/callcenter/team")} style={{ padding: "6px 12px", fontSize: 13 }}>Back to team</button>
      </div>
    );
  }
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
      <button className="btn btn-ghost" onClick={promote} disabled={busy} style={{ padding: "6px 12px", fontSize: 13 }}>{busy ? "Saving…" : "Make floor manager"}</button>
      {msg && <span style={{ fontSize: 12.5, color: "var(--amber)" }}>{msg.text}</span>}
    </div>
  );
}

/** The agent page's "Change role" for a senior manager. That page shows agents
 *  only, so once they're a manager it heads back to Team. */
export function AgentRoleControl({ person, pods, offices }: { person: RolePerson; pods: Pod[]; offices: Office[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  if (!open) {
    return <button className="btn btn-ghost" onClick={() => setOpen(true)} style={{ padding: "6px 12px", fontSize: 13 }}>Change role</button>;
  }
  return (
    <div style={{ flexBasis: "100%" }}>
      <RoleEditor
        person={person}
        pods={pods}
        offices={offices}
        onClose={() => setOpen(false)}
        afterSave={(role) => (role === "SETTER" ? router.refresh() : setTimeout(() => router.push("/callcenter/team"), 1200))}
      />
    </div>
  );
}
