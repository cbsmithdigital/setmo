import { prisma } from "@/lib/db";
import { getAllowance, getSetterAnalytics, type AnalyticsRange } from "@/lib/queries";
import { skillName, skillTier, skillShort, rubricFor } from "@/lib/skills";
import { fullName, initialsOf } from "@/lib/format";
import { getPlatformConfig, promoInfo } from "@/lib/config";
import { activationFrom } from "@/lib/pricing";
import { hasSignupBonusGrant } from "@/lib/usage";
import { getStaffRealCalls } from "@/lib/realcalls-stats";

// The free assessment's stand-in setter (audit-…@prospect.setmo) owns the
// baseline call but isn't a person, so it's never listed or counted as a teammate.
const NOT_STAND_IN = { NOT: { email: { endsWith: "@prospect.setmo" } } };
// The baseline call itself stays in the skill heatmap and on its own page (the
// claim screen promises the practice keeps it), named as the baseline rather
// than after the owner, who may not be the one who ran it.
const isStandIn = (email: string) => email.endsWith("@prospect.setmo");
const BASELINE_NAME = "Baseline assessment";

// $44.95, $159 — cents only when there are some.
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

// The default analytics window for office views — this calendar month, matching
// the setter dashboard + the team-member detail page so numbers agree.
export function thisMonthRange(): AnalyticsRange {
  const n = new Date();
  return { from: new Date(n.getFullYear(), n.getMonth(), 1), to: n };
}

// Average each skill across ALL real (≥1 min) sessions in the window for the
// given offices — "good overall data," not just the last call.
export async function skillAveragesOverSessions(officeIds: string[], range: AnalyticsRange) {
  const sessions = await prisma.session.findMany({
    where: {
      officeId: { in: officeIds },
      callCenterOrgId: null, // exclude external call-center agents from a practice's own-team stats
      kind: "PRACTICE", // real (LIVE) calls stay out of practice analytics
      status: "SCORED",
      durationSeconds: { gte: 60 },
      startedAt: { gte: range.from, lte: range.to },
      evaluation: { isNot: null },
    },
    include: { evaluation: { omit: { rawPayload: true }, include: { skills: true } } },
  });
  const sums = new Map<string, { t: number; n: number }>();
  for (const s of sessions)
    for (const sk of s.evaluation!.skills) {
      const c = sums.get(sk.skillKey) ?? { t: 0, n: 0 };
      c.t += Number(sk.score);
      c.n++;
      sums.set(sk.skillKey, c);
    }
  const order = rubricFor("IMPLANT").map((s) => s.key);
  return order
    .filter((k) => sums.has(k))
    .map((k) => ({ key: k, name: skillName(k), tier: skillTier(k), avg: Number((sums.get(k)!.t / sums.get(k)!.n).toFixed(1)) }));
}

export type SetterStatus = "top" | "rising" | "steady" | "watch" | "new";

export function computeStatus(avg: number, delta: number, count: number): SetterStatus {
  if (count < 3) return "new";
  if (avg < 3.8) return "watch";
  if (avg >= 4.6) return "top";
  if (delta >= 0.2) return "rising";
  return "steady";
}

export type TeamRow = {
  id: string;
  name: string;
  initials: string;
  avg: number;
  delta: number;
  usageHours: number;
  sessions: number;
  lastActive: Date | null;
  trend: number[];
  recSkill: string | null;
  rec: string | null;
  status: SetterStatus;
};

// Per-setter aggregates for the whole office over a window (default: this month),
// computed in one pass.
export async function getOfficeTeam(officeId: string, range: AnalyticsRange = thisMonthRange()): Promise<TeamRow[]> {
  const [setters, sessions, recs] = await Promise.all([
    prisma.user.findMany({
      where: { officeId, role: "SETTER", status: "ACTIVE", ...NOT_STAND_IN },
      select: { id: true, firstName: true, lastName: true },
    }),
    prisma.session.findMany({
      // windowed, excluding sub-minute hang-ups/interruptions, external call-center
      // agents, and real (LIVE) calls — practice analytics only
      where: { officeId, callCenterOrgId: null, kind: "PRACTICE", status: "SCORED", durationSeconds: { gte: 60 }, startedAt: { gte: range.from, lte: range.to } },
      orderBy: { startedAt: "asc" },
      include: { evaluation: { select: { overallScore: true } } },
    }),
    prisma.recommendation.findMany({
      where: { status: "ACTIVE", setter: { officeId } },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const byUser = new Map<string, { overalls: number[]; durations: number[]; last: Date | null }>();
  for (const s of sessions) {
    const u = byUser.get(s.setterId) ?? { overalls: [], durations: [], last: null };
    if (s.evaluation?.overallScore != null) u.overalls.push(Number(s.evaluation.overallScore));
    u.durations.push(s.durationSeconds ?? 0);
    if (!u.last || s.startedAt > u.last) u.last = s.startedAt;
    byUser.set(s.setterId, u);
  }
  const recByUser = new Map<string, { skillKey: string; reason: string }>();
  for (const r of recs) {
    if (!recByUser.has(r.setterId)) recByUser.set(r.setterId, { skillKey: r.skillKey, reason: r.reason });
  }

  const rows = setters.map((u) => {
    const agg = byUser.get(u.id) ?? { overalls: [], durations: [], last: null };
    const count = agg.overalls.length;
    const avg = count ? agg.overalls.reduce((a, b) => a + b, 0) / count : 0;
    const delta = count > 1 ? agg.overalls[count - 1] - agg.overalls[count - 2] : 0;
    const rec = recByUser.get(u.id);
    return {
      id: u.id,
      name: fullName(u.firstName, u.lastName),
      initials: initialsOf(u.firstName, u.lastName),
      avg,
      delta: Number(delta.toFixed(1)),
      usageHours: agg.durations.reduce((a, b) => a + b, 0) / 3600,
      sessions: count,
      lastActive: agg.last,
      trend: agg.overalls.slice(-7),
      recSkill: rec ? skillName(rec.skillKey) : null,
      rec: rec?.reason ?? null,
      status: computeStatus(avg, delta, count),
    };
  });

  return rows.sort((a, b) => b.avg - a.avg);
}

export type MemberRow = {
  id: string;
  name: string;
  email: string;
  initials: string;
  roles: string[]; // Role enum values; deduped across primary + memberships
  status: "INVITED" | "ACTIVE" | "DISABLED";
};

/** Everyone attached to the office — any role, any status — for the roster. */
export async function getOfficeMembers(officeId: string): Promise<MemberRow[]> {
  // In a partner's demo, the partner's own logins share the office — they aren't
  // part of the demo team, and their real emails shouldn't sit in a roster that's
  // shown to prospects.
  const office = await prisma.office.findUnique({ where: { id: officeId }, select: { isDemo: true } });
  const users = await prisma.user.findMany({
    where: { officeId, ...NOT_STAND_IN, ...(office?.isDemo ? { partnerId: null } : {}) },
    select: { id: true, email: true, firstName: true, lastName: true, role: true, status: true, memberships: { select: { role: true } } },
    orderBy: [{ firstName: "asc" }, { email: "asc" }],
  });
  return users.map((u) => ({
    id: u.id,
    name: fullName(u.firstName, u.lastName),
    email: u.email,
    initials: initialsOf(u.firstName, u.lastName),
    roles: Array.from(new Set<string>([u.role, ...u.memberships.map((m) => m.role)])),
    status: u.status,
  }));
}

export async function getOfficeOverview(officeId: string, range: AnalyticsRange = thisMonthRange()) {
  const [team, allowance, office, subscription, skills] = await Promise.all([
    getOfficeTeam(officeId, range),
    getAllowance(officeId),
    prisma.office.findUnique({ where: { id: officeId } }),
    prisma.subscription.findUnique({ where: { officeId } }),
    getOfficeSkillHeatmap(officeId, range),
  ]);

  const withSessions = team.filter((t) => t.sessions > 0);
  const teamAvg = withSessions.length
    ? withSessions.reduce((a, t) => a + t.avg, 0) / withSessions.length
    : 0;

  const weekAgo = new Date(Date.now() - 7 * 86400_000);
  const sessionsThisWeek = await prisma.session.count({
    where: { officeId, callCenterOrgId: null, kind: "PRACTICE", status: "SCORED", durationSeconds: { gte: 60 }, startedAt: { gte: weekAgo } },
  });

  // Office strengths + gaps (this month) for the overview card.
  const ranked = [...skills].sort((a, b) => b.avg - a.avg);
  const topSkills = ranked.slice(0, 2);
  const gapSkills = ranked.slice(-2).reverse();

  return {
    practiceName: office?.name ?? "Your practice",
    city: office?.city ?? "",
    seats: subscription?.seats ?? office?.seatCount ?? team.length,
    teamAvg,
    activeSetters: withSessions.length,
    sessionsThisWeek,
    allowance,
    team,
    skills,
    topSkills,
    gapSkills,
    attention: team.filter((t) => t.status === "watch" || t.status === "new"),
  };
}

// Team-wide skill averages over this month (every real call, not just the last
// one) — the office's systemic strengths/gaps.
export async function getOfficeSkillHeatmap(officeId: string, range: AnalyticsRange = thisMonthRange()) {
  return skillAveragesOverSessions([officeId], range);
}

// Setter × skill heatmap matrix for the office over a window — same shape the
// SkillMatrix component renders for the group (one level down).
export async function getOfficeSkillMatrix(officeId: string, range: AnalyticsRange = thisMonthRange()) {
  const [setters, sessions] = await Promise.all([
    prisma.user.findMany({ where: { officeId, role: "SETTER" }, select: { id: true, email: true, firstName: true, lastName: true } }),
    prisma.session.findMany({
      where: { officeId, callCenterOrgId: null, kind: "PRACTICE", status: "SCORED", durationSeconds: { gte: 60 }, startedAt: { gte: range.from, lte: range.to }, evaluation: { isNot: null } },
      include: { evaluation: { omit: { rawPayload: true }, include: { skills: true } } },
    }),
  ]);
  const order = rubricFor("IMPLANT").map((s) => s.key);
  const r1 = (n: number) => Number(n.toFixed(1));

  // per-setter accumulators
  const acc = new Map<string, { overalls: number[]; sums: Map<string, { t: number; n: number }> }>();
  for (const s of sessions) {
    if (s.evaluation!.skills.length === 0 || s.evaluation!.overallScore == null) continue;
    const a = acc.get(s.setterId) ?? { overalls: [] as number[], sums: new Map<string, { t: number; n: number }>() };
    a.overalls.push(Number(s.evaluation!.overallScore));
    for (const k of s.evaluation!.skills) {
      const c = a.sums.get(k.skillKey) ?? { t: 0, n: 0 };
      c.t += Number(k.score);
      c.n++;
      a.sums.set(k.skillKey, c);
    }
    acc.set(s.setterId, a);
  }

  const nameById = new Map(setters.map((u) => [u.id, isStandIn(u.email) ? BASELINE_NAME : fullName(u.firstName, u.lastName)]));
  const rows = [...acc.entries()]
    .map(([id, a]) => ({
      id,
      name: nameById.get(id) ?? "Setter",
      avg: r1(a.overalls.reduce((x, y) => x + y, 0) / a.overalls.length),
      cells: order.map((k) => {
        const c = a.sums.get(k);
        return { key: k, score: c ? r1(c.t / c.n) : null };
      }),
    }))
    .sort((a, b) => b.avg - a.avg);

  return { skills: order.map((k) => ({ key: k, short: skillShort(k) })), rows };
}

// Everything the Office Admin coach needs to be grounded + to take actions.
export async function getOfficeCoachContext(officeId: string) {
  const { getTrainingImpact } = await import("@/lib/coaching");
  const [overview, heatmap, outcomes, trainings, trainingImpact] = await Promise.all([
    getOfficeOverview(officeId),
    getOfficeSkillHeatmap(officeId),
    prisma.officeOutcome.findMany({ where: { officeId }, orderBy: { periodLabel: "desc" }, take: 3 }),
    prisma.training.findMany({ where: { status: "PUBLISHED" }, select: { id: true, title: true, targetSkillKey: true } }),
    getTrainingImpact(officeId),
  ]);

  return {
    overview,
    heatmap,
    outcomes,
    trainings: trainings.map((t) => ({ id: t.id, title: t.title, skillKey: t.targetSkillKey })),
    trainingImpact,
    setters: overview.team.map((t) => ({ id: t.id, name: t.name })),
  };
}

export function currentPeriod() {
  const d = new Date();
  return {
    label: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
    name: d.toLocaleString("en-US", { month: "long", year: "numeric" }),
  };
}

export async function getOutcome(officeId: string, periodLabel: string) {
  return prisma.officeOutcome.findUnique({ where: { officeId_periodLabel: { officeId, periodLabel } } });
}

// First-run activation checklist for a new account. Each step auto-completes from
// real state; the card hides once everything's done.
export async function getOnboarding(officeId: string) {
  const [sub, allowance, setterCount, office, cfg] = await Promise.all([
    prisma.subscription.findUnique({ where: { officeId }, select: { status: true } }),
    getAllowance(officeId),
    prisma.user.count({ where: { officeId, role: "SETTER", ...NOT_STAND_IN } }),
    prisma.office.findUnique({ where: { id: officeId }, select: { isDemo: true } }),
    getPlatformConfig(),
  ]);
  // A demo account is set up and funded by SetMo — there's nothing to activate,
  // buy or invite, so the checklist never shows.
  if (office?.isDemo) return { steps: [], doneCount: 0, allDone: true };
  const active = sub?.status === "ACTIVE";
  // Day one, from the live config (the checkout's math): a month of access plus
  // starter tokens, or access alone while this office can still get the sign-up
  // promo's bonus tokens (same rule as the billing page).
  const start = activationFrom(cfg, cfg.monthlyTokenDiscountPct);
  const promo = !active && !(await hasSignupBonusGrant(officeId)) ? promoInfo(cfg) : null;
  const accessDesc = promo && promo.monthlyTokens > 0
    ? `${usd(start.access)}/mo, with ${promo.monthlyTokens.toLocaleString()} free tokens if you activate by ${promo.endsAt} — cancel anytime`
    : `${usd(start.access)}/mo plus starter tokens from ${usd(start.starter)} — month-to-month, cancel anytime`;
  // Office-admin setup only — running a practice call is a setter step
  // (see getSetterOnboarding), so it's intentionally not listed here.
  const steps = [
    { key: "access", label: "Activate Practice Access", desc: accessDesc, href: "/office/billing", cta: "Activate", done: active },
    { key: "minutes", label: "Add practice tokens", desc: active ? "Buy a token balance — every call draws from it" : "Starter tokens come with activation — every call draws from them", href: "/office/billing", cta: "Buy tokens", done: allowance.purchasedMin > 0 },
    { key: "team", label: "Invite your team", desc: "Add setters & managers — free and unlimited", href: "/office/team", cta: "Invite", done: setterCount >= 1 },
  ];
  return { steps, doneCount: steps.filter((s) => s.done).length, allDone: steps.every((s) => s.done) };
}

export async function getOfficeSetterDetail(officeId: string, setterId: string, range?: AnalyticsRange) {
  const setter = await prisma.user.findFirst({
    where: { id: setterId, officeId, role: "SETTER" },
    select: { id: true, email: true, firstName: true, lastName: true },
  });
  if (!setter) return null;
  const baseline = isStandIn(setter.email);

  // Same period analytics the setter sees — windowed, vs the previous period,
  // <1-min calls excluded, and the chart carries all 8 skills + overall.
  const now = new Date();
  const current: AnalyticsRange = range ?? { from: new Date(now.getTime() - 30 * 86400_000), to: now };
  const len = current.to.getTime() - current.from.getTime();
  const prior: AnalyticsRange = { from: new Date(current.from.getTime() - len), to: current.from };

  const [a, rec, callRows] = await Promise.all([
    getSetterAnalytics(setterId, current, prior, { allSkills: true }),
    prisma.recommendation.findFirst({
      where: { setterId, status: "ACTIVE" },
      orderBy: { createdAt: "desc" },
      include: { training: true },
    }),
    // Every individual call — so the admin can open + listen to ANY of the
    // setter's conversations, not just the saved ones. Deliberately NOT windowed
    // by the analytics range: a calendar-month default would hide last month's
    // calls the moment the month rolls over. Most recent 50, office-scoped.
    prisma.session.findMany({
      where: { setterId, officeId, kind: "PRACTICE", status: "SCORED", evaluation: { isNot: null } },
      orderBy: { startedAt: "desc" },
      take: 50,
      select: { id: true, startedAt: true, durationSeconds: true, personaSeed: true, saved: true, audioPath: true, elevenlabsConversationId: true, evaluation: { select: { overallScore: true } } },
    }),
  ]);

  // Real calls (the box's numbers), when they're on for the office: the shared
  // skills beside the practice scores above.
  const realCalls = await getStaffRealCalls(officeId, setterId, current, a.perSkill.map((s) => ({ key: s.key, score: s.score })));

  const calls = callRows
    .filter((s) => (s.durationSeconds ?? 0) >= 60 && s.evaluation?.overallScore != null)
    .map((s) => ({
      id: s.id,
      persona: (s.personaSeed as { persona?: string } | null)?.persona ?? "Practice lead",
      when: s.startedAt,
      durationSeconds: s.durationSeconds ?? 0,
      score: Number(s.evaluation!.overallScore),
      saved: s.saved,
      // A recording exists (stored) OR is recoverable from ElevenLabs by conv id.
      hasRecording: Boolean(s.audioPath || s.elevenlabsConversationId),
    }));

  return {
    id: setter.id,
    name: baseline ? BASELINE_NAME : fullName(setter.firstName, setter.lastName),
    baseline,
    avg: a.overallAvg,
    delta: a.overallDelta,
    hasPrior: a.hasPrior,
    usageHours: a.hours,
    sessions: a.reps,
    focus: a.focus,
    mostImproved: a.mostImproved,
    points: a.points,
    series: a.series,
    snapshot: a.perSkill,
    recommendation: rec ? { skill: skillName(rec.skillKey), reason: rec.reason, training: rec.training.title } : null,
    calls,
    realCalls,
  };
}
