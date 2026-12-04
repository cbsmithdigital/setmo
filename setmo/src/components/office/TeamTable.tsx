"use client";

import Link from "next/link";
import { useState } from "react";
import { Sparkline, Delta } from "@/components/ui/widgets";
import { relativeShort } from "@/lib/format";

type Row = {
  id: string;
  name: string;
  initials: string;
  avg: number;
  delta: number;
  usageHours: number;
  sessions: number;
  lastActive: Date | string | null;
  trend: number[];
  recSkill: string | null;
  status: string;
  podName?: string; // shown as a prefix on the sub-line (senior center-wide roster)
};

function trendColor(status: string) {
  return status === "watch" ? "#fbbf24" : status === "new" ? "#a78bfa" : "#34d399";
}

type Usage = { tokens: number; minutes: number; seconds: number };
type UsageKey = "today" | "week" | "month";
const USAGE_COLS: [UsageKey, string][] = [["today", "Today"], ["week", "This week"], ["month", "This month"]];

// Reused by the office team page (setters) and the call-center floor-manager team
// page (agents) — `hrefBase`/`noun` retarget the row links + labels. With `usage`
// (call centers: tokens on the shared pool), the hours-used column becomes
// today / this week / this month, and clicking one sorts by it. With `realCalls`
// (practices with real calls on), a column shows each person's average on graded
// real calls this period.
export function TeamTable({ rows, hrefBase = "/office/team", noun = "setter", usage, realCalls }: {
  rows: Row[];
  hrefBase?: string;
  noun?: string;
  usage?: Record<string, Record<UsageKey, Usage>>;
  realCalls?: Record<string, { graded: number; avg: number }>;
}) {
  const nounCap = noun.charAt(0).toUpperCase() + noun.slice(1);
  const FILTERS: [string, string][] = [
    ["all", `All ${noun}s`],
    ["rising", "Rising"],
    ["attention", "Needs attention"],
  ];
  const [filter, setFilter] = useState("all");
  const [sortBy, setSortBy] = useState<UsageKey | null>(null); // null: the order given (by score)
  const zero: Usage = { tokens: 0, minutes: 0, seconds: 0 };
  const use = (id: string, k: UsageKey) => usage?.[id]?.[k] ?? zero;
  const filtered = rows
    .filter((t) =>
      filter === "all"
        ? true
        : filter === "rising"
          ? t.status === "rising" || t.status === "top"
          : t.status === "watch" || t.status === "new"
    )
    .sort((a, b) => (sortBy ? use(b.id, sortBy).seconds - use(a.id, sortBy).seconds : 0));

  const cols = usage
    ? "2fr .75fr .75fr .75fr .7fr 1.3fr 1.4fr 30px"
    : realCalls
      ? "2fr 1.1fr .8fr 1.3fr 1fr 1.4fr 30px"
      : "2fr 1.3fr 1fr 1.3fr 1.6fr 30px";

  return (
    <>
      <div style={{ display: "flex", gap: 8, marginBottom: 18 }}>
        {FILTERS.map(([k, l]) => (
          <button key={k} className={"btn " + (filter === k ? "btn-primary" : "btn-ghost")} style={{ padding: "9px 16px", fontSize: 14 }} onClick={() => setFilter(k)}>
            {l}
          </button>
        ))}
      </div>

      <div className="card rise" style={{ overflowX: "auto" }}>
        <div className="tt-inner" style={{ minWidth: usage ? 860 : realCalls ? 780 : 680 }}>
        <div
          className="tt-row"
          style={{ display: "grid", gridTemplateColumns: cols, gap: 16, padding: "14px 22px", borderBottom: "1px solid var(--line)", fontSize: 11.5, fontWeight: 700, letterSpacing: ".08em", textTransform: "uppercase", color: "var(--muted)" }}
        >
          <div>{nounCap}</div>
          {usage ? (
            USAGE_COLS.map(([k, label]) => (
              <button key={k} className="tt-opt" onClick={() => setSortBy(sortBy === k ? null : k)} title={`Sort by tokens used ${label.toLowerCase()}`}
                style={{ all: "unset", cursor: "pointer", color: sortBy === k ? "var(--text)" : "var(--muted)" }}>
                {label}{sortBy === k ? " ↓" : ""}
              </button>
            ))
          ) : (
            <div className="tt-opt">Usage</div>
          )}
          <div className="tt-opt">Sessions</div>
          <div>Avg score</div>
          {realCalls && <div className="tt-opt" title="Average score on graded real calls this period">Real calls</div>}
          <div className="tt-opt">Coach next</div>
          <div />
        </div>

        {filtered.length === 0 && <div className="card-pad muted" style={{ fontSize: 14 }}>No {noun}s in this view.</div>}

        {filtered.map((t, i) => (
          <Link
            key={t.id}
            href={`${hrefBase}/${t.id}`}
            className="tt-row"
            style={{ display: "grid", gridTemplateColumns: cols, gap: 16, alignItems: "center", padding: "15px 22px", borderTop: i ? "1px solid var(--line-soft)" : "none" }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
              <div className="lb-av" style={{ width: 38, height: 38, fontSize: 13 }}>{t.initials}</div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 14.5 }}>{t.name}</div>
                <div className="muted" style={{ fontSize: 12 }}>{t.podName ? `${t.podName} · ` : ""}Active {relativeShort(t.lastActive ? new Date(t.lastActive) : null)}</div>
              </div>
            </div>
            {usage ? (
              USAGE_COLS.map(([k]) => {
                const u = use(t.id, k);
                return (
                  <div key={k} className="tt-opt">
                    <div style={{ fontWeight: 700, fontSize: 14 }}>{u.tokens.toLocaleString()}</div>
                    <div className="muted" style={{ fontSize: 11.5 }}>{u.seconds ? (u.minutes ? `${u.minutes} min` : "<1 min") : "tokens"}</div>
                  </div>
                );
              })
            ) : (
              <div className="tt-opt">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div style={{ flex: 1, height: 6, borderRadius: 99, background: "#181828", overflow: "hidden", maxWidth: 90 }}>
                    <div style={{ height: "100%", width: Math.min(100, (t.usageHours / 3) * 100) + "%", background: "var(--grad)", borderRadius: 99 }} />
                  </div>
                </div>
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>{t.usageHours.toFixed(1)}h used</div>
              </div>
            )}
            <div className="tt-opt" style={{ fontWeight: 600, fontSize: 14 }}>{t.sessions}</div>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <Sparkline data={t.trend.length > 1 ? t.trend : [t.avg || 0, t.avg || 0]} w={56} h={26} color={trendColor(t.status)} fill={false} />
              <span className="mint-text" style={{ fontFamily: "var(--font-lato)", fontWeight: 900, fontSize: 18 }}>{t.avg ? t.avg.toFixed(1) : "—"}</span>
              <Delta v={t.delta} />
            </div>
            {realCalls && (
              <div className="tt-opt">
                {realCalls[t.id] ? (
                  <>
                    <div style={{ fontFamily: "var(--font-lato)", fontWeight: 900, fontSize: 16 }}>{realCalls[t.id].avg.toFixed(1)}</div>
                    <div className="muted" style={{ fontSize: 11.5 }}>{realCalls[t.id].graded} call{realCalls[t.id].graded === 1 ? "" : "s"}</div>
                  </>
                ) : (
                  <span className="muted" style={{ fontSize: 12.5 }}>No calls</span>
                )}
              </div>
            )}
            <div className="tt-opt">{t.recSkill ? <span className="chip purple" style={{ padding: "4px 10px", fontSize: 12 }}>{t.recSkill}</span> : <span className="muted" style={{ fontSize: 12.5 }}>—</span>}</div>
            <div style={{ color: "var(--muted)" }}>›</div>
          </Link>
        ))}
        </div>
      </div>
    </>
  );
}
