"use client";

import { useMemo, useState } from "react";

// Usage on the practice pool, person by person (lib/callcenter-usage): today,
// this week, this month and all time, sortable, with a spreadsheet download.

type B = { seconds: number; tokens: number; minutes: number; calls: number; coaching: number };
type Key = "today" | "week" | "month" | "all";
export type UsageRow = { id: string; name: string; email: string; roleLabel: string; podName: string; status: string; today: B; week: B; month: B; all: B };

const COLS: [Key, string][] = [["today", "Today"], ["week", "This week"], ["month", "This month"], ["all", "All time"]];
const minLabel = (b: B) => (b.seconds > 0 && b.minutes === 0 ? "<1 min" : `${b.minutes.toLocaleString()} min`);

/** One spreadsheet cell: quoted when needed, and never read as a formula. */
function cell(v: string | number): string {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function UsageByPerson({ rows, totals, fileName, title = "Usage by person", sub }: {
  rows: UsageRow[];
  totals: Record<Key, B>;
  fileName: string;
  title?: string;
  sub?: string;
}) {
  const [sort, setSort] = useState<Key>("month");
  const sorted = useMemo(
    () => [...rows].sort((a, b) => b[sort].seconds - a[sort].seconds || b.all.seconds - a.all.seconds || a.name.localeCompare(b.name)),
    [rows, sort]
  );

  function download() {
    const head = ["Name", "Email", "Role", "Pod", "Status", "Today (tokens)", "This week (tokens)", "This month (tokens)", "All time (tokens)", "All time (minutes)", "Practice calls (all time)", "Coaching sessions (all time)"];
    const body = sorted.map((r) => [r.name, r.email, r.roleLabel, r.podName, r.status.toLowerCase(), r.today.tokens, r.week.tokens, r.month.tokens, r.all.tokens, r.all.minutes, r.all.calls, r.all.coaching]);
    const csv = [head, ...body].map((line) => line.map(cell).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a); // Firefox clicks only links on the page
    a.click();
    a.remove();
    // Releasing the file right away cancels the download in Chrome.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  const cols = "2.2fr 1fr 1fr 1fr 1fr";
  return (
    <div className="card rise" style={{ overflowX: "auto" }}>
      <div style={{ minWidth: 640 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "16px 22px 0", flexWrap: "wrap" }}>
          <div>
            <h3 style={{ fontSize: 17 }}>{title}</h3>
            {sub && <p className="muted" style={{ fontSize: 12.5, marginTop: 2 }}>{sub}</p>}
          </div>
          <button className="btn btn-ghost" onClick={download} disabled={!rows.length} style={{ padding: "7px 12px", fontSize: 13 }}>Download spreadsheet</button>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: cols, gap: 12, padding: "14px 22px 10px", borderBottom: "1px solid var(--line)", fontSize: 11.5, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--muted)" }}>
          <div>Person</div>
          {COLS.map(([k, label]) => (
            <button key={k} onClick={() => setSort(k)} title={`Sort by ${label.toLowerCase()}`}
              style={{ all: "unset", cursor: "pointer", textAlign: "right", color: sort === k ? "var(--text)" : "var(--muted)" }}>
              {label}{sort === k ? " ↓" : ""}
            </button>
          ))}
        </div>
        {sorted.length === 0 && <div className="card-pad muted" style={{ fontSize: 14 }}>No one here yet.</div>}
        {sorted.map((r, i) => (
          <div key={r.id} style={{ display: "grid", gridTemplateColumns: cols, gap: 12, alignItems: "center", padding: "11px 22px", borderTop: i ? "1px solid var(--line-soft)" : "none", opacity: r.all.seconds ? 1 : 0.6 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.name}</div>
              <div className="muted" style={{ fontSize: 12 }}>{[r.roleLabel, r.podName, r.status !== "ACTIVE" ? r.status.toLowerCase() : ""].filter(Boolean).join(" · ")}</div>
            </div>
            {COLS.map(([k]) => (
              <div key={k} style={{ textAlign: "right" }}>
                <div style={{ fontWeight: 700, fontSize: 14 }}>{r[k].tokens.toLocaleString()}</div>
                <div className="muted" style={{ fontSize: 11.5 }}>{r[k].seconds ? minLabel(r[k]) : "—"}</div>
              </div>
            ))}
          </div>
        ))}
        {sorted.length > 1 && (
          <div style={{ display: "grid", gridTemplateColumns: cols, gap: 12, alignItems: "center", padding: "12px 22px 16px", borderTop: "1px solid var(--line)" }}>
            <div style={{ fontWeight: 700, fontSize: 14 }}>Everyone</div>
            {COLS.map(([k]) => (
              <div key={k} style={{ textAlign: "right" }}>
                <div style={{ fontWeight: 800, fontSize: 14 }}>{totals[k].tokens.toLocaleString()}</div>
                <div className="muted" style={{ fontSize: 11.5 }}>{minLabel(totals[k])}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
