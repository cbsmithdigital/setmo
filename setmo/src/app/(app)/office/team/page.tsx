import Link from "next/link";
import { requireRole } from "@/lib/auth";
import { resolveAnalyticsRange } from "@/lib/queries";
import { getOfficeTeam, getOfficeSkillMatrix, getOfficeMembers } from "@/lib/office";
import { getOfficeRealCalls } from "@/lib/realcalls-stats";
import { hasRealCalls } from "@/lib/realcalls";
import { TeamTable } from "@/components/office/TeamTable";
import { MembersPanel } from "@/components/office/MembersPanel";
import { InviteButton } from "@/components/office/InviteButton";
import { ProgressControls } from "@/components/progress/ProgressControls";
import { SkillMatrix } from "@/components/office/SkillMatrix";
import { Icon } from "@/components/ui/Icon";

const PRESETS = [
  { key: "30d", label: "30 days" },
  { key: "month", label: "This month" },
  { key: "lastmonth", label: "Last month" },
  { key: "60d", label: "60 days" },
  { key: "3m", label: "3 months" },
  { key: "all", label: "All time" },
];

export default async function OfficeTeamPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string }>;
}) {
  const user = await requireRole("OFFICE_ADMIN", "GROUP_ADMIN", "PLATFORM_ADMIN");
  const sp = await searchParams;
  // Default = rolling last 30 days (not calendar month, which empties on rollover).
  const { key, range, label } = resolveAnalyticsRange({ ...sp, range: sp.range ?? "30d" });
  const [team, matrix, members, realCalls, canOpenRealCalls] = await Promise.all([
    getOfficeTeam(user.officeId!, range),
    getOfficeSkillMatrix(user.officeId!, range),
    getOfficeMembers(user.officeId!),
    getOfficeRealCalls(user.officeId!, range),
    hasRealCalls(user),
  ]);

  return (
    <>
      <div className="topbar">
        <div className="tb-greet">
          <h1>Team</h1>
          <p>Every setter&apos;s usage, score trend, and what to coach next · {label.toLowerCase()}.</p>
        </div>
        <div className="tb-right" style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <ProgressControls active={key} from={sp.from} to={sp.to} basePath="/office/team" presets={PRESETS} />
          <InviteButton allowGroupAdmin={!!user.organizationId && user.roles.some((r) => r === "GROUP_ADMIN" || r === "PLATFORM_ADMIN")} />
          {/* the install steps + a link to send the team */}
          <Link className="btn btn-ghost" href="/install">
            <Icon name="qr" size={16} /> Phone app
          </Link>
        </div>
      </div>
      <div className="content">
        <MembersPanel members={members} currentUserId={user.id} />
        {realCalls && realCalls.unmatched > 0 && (
          <div className="card card-pad rise" style={{ marginBottom: 18, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 14, flexWrap: "wrap" }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14.5 }}>
                {realCalls.unmatched} real call{realCalls.unmatched === 1 ? "" : "s"} in this period {realCalls.unmatched === 1 ? "isn't" : "aren't"} matched to anyone yet.
              </div>
              <div className="muted" style={{ fontSize: 13 }}>Open each one in Real calls and choose who took it, so it counts toward the right person.</div>
            </div>
            {canOpenRealCalls && (
              <Link className="btn btn-ghost" href="/realcalls">
                <Icon name="shield" size={15} /> Open real calls
              </Link>
            )}
          </div>
        )}
        <TeamTable rows={team} realCalls={realCalls?.byStaff} />

        <div className="card card-pad rise" style={{ marginTop: 18 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
            <Icon name="target" size={15} />
            <h3 style={{ fontSize: 18 }}>Skill heatmap by setter</h3>
          </div>
          <p className="muted" style={{ fontSize: 12.5, marginBottom: 14 }}>
            Averaged across this period. A warm column flags a skill the whole team needs; a warm row is one setter to coach.
          </p>
          <SkillMatrix skills={matrix.skills} rows={matrix.rows} rowLabel="Setter" hrefBase="/office/team" />
        </div>
      </div>
    </>
  );
}
