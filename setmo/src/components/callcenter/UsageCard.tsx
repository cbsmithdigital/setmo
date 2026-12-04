import Link from "next/link";
import type { UsageBucket, UsagePeriods, UsageGroup } from "@/lib/callcenter-usage";

// Practice-pool usage for today / this week / this month (lib/callcenter-usage):
// tokens big, minutes and calls under. An optional split adds one line per
// group (pod, or role) that adds up to the totals.

export function usageDetail(b: UsageBucket): string {
  const min = b.seconds > 0 && b.minutes === 0 ? "<1 min" : `${b.minutes.toLocaleString()} min`;
  const parts = [min, `${b.calls} call${b.calls === 1 ? "" : "s"}`];
  if (b.coaching) parts.push(`${b.coaching} coaching`);
  return parts.join(" · ");
}

const COLS: ["today" | "week" | "month", string][] = [["today", "Today"], ["week", "This week"], ["month", "This month"]];

export function UsageCard({ title, sub, usage, split, splitLabel = "Tokens by pod", link }: {
  title: string;
  sub?: string;
  usage: UsagePeriods;
  split?: UsageGroup[];
  splitLabel?: string;
  link?: { href: string; label: string };
}) {
  return (
    <div className="card card-pad rise">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, marginBottom: sub ? 2 : 12 }}>
        <h3 style={{ fontSize: 17 }}>{title}</h3>
        {link && <Link className="muted" style={{ fontSize: 13, fontWeight: 600, whiteSpace: "nowrap" }} href={link.href}>{link.label}</Link>}
      </div>
      {sub && <p className="muted" style={{ fontSize: 12.5, marginBottom: 12 }}>{sub}</p>}
      <div className="grid g-3" style={{ gap: 12 }}>
        {COLS.map(([k, label]) => (
          <div key={k} style={{ background: "var(--s2)", borderRadius: 12, padding: "12px 14px" }}>
            <div className="muted" style={{ fontSize: 11, fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase" }}>{label}</div>
            <div style={{ display: "flex", alignItems: "baseline", gap: 6, marginTop: 4 }}>
              <span className="grad-text" style={{ fontFamily: "var(--font-lato)", fontWeight: 900, fontSize: 26 }}>{usage[k].tokens.toLocaleString()}</span>
              <span className="muted" style={{ fontSize: 12 }}>tokens</span>
            </div>
            <div className="muted" style={{ fontSize: 12 }}>{usageDetail(usage[k])}</div>
          </div>
        ))}
      </div>
      {split && split.length > 1 && (
        <div style={{ marginTop: 14, fontSize: 13 }}>
          <div className="muted" style={{ display: "grid", gridTemplateColumns: "1.5fr 1fr 1fr 1fr", gap: 8, paddingBottom: 6, fontSize: 11, fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase" }}>
            <span>{splitLabel}</span>
            {COLS.map(([k, label]) => <span key={k} style={{ textAlign: "right" }}>{label}</span>)}
          </div>
          {split.map((g) => (
            <div key={g.key} style={{ display: "grid", gridTemplateColumns: "1.5fr 1fr 1fr 1fr", gap: 8, padding: "7px 0", borderTop: "1px solid var(--line-soft)" }}>
              <span>{g.label}</span>
              {COLS.map(([k]) => <span key={k} style={{ textAlign: "right", fontWeight: 600 }}>{g[k].tokens.toLocaleString()}</span>)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
