import { prisma } from "@/lib/db";
import { ensureRecording } from "@/lib/storage";
import { getMinuteBalance, lastPurchasedMinutes } from "@/lib/usage";
import { callShowRate } from "@/lib/audit";
import { skillName, skillTier, rubricFor, rubricForEvaluation, type SkillTierKey } from "@/lib/skills";
import { packFor } from "@/lib/packs/registry";
import { SERVICE_META, SERVICE_ORDER } from "@/lib/service-meta";
import { fullName, initialsOf } from "@/lib/format";
import { leadChoiceOptions } from "@/lib/lead-choice";
import { leadRevealFromSeed } from "@/lib/realism/lead-card";
import { leadInPlay } from "@/lib/session-lead";
import type { ServiceKey } from "@/generated/prisma/client";
import { heldPodIds } from "@/lib/callcenter-pods";

// ---------- allowance pool ----------
// Minute balance for a location (purchased − used, rolling). Field names kept
// minute-first; see getMinuteBalance in usage.ts for the source of truth.
export async function getAllowance(officeId: string) {
  return getMinuteBalance(officeId);
}

// ---------- service picker ----------
export async function getServiceOptions(officeId: string) {
  const [agents, officeServices] = await Promise.all([
    prisma.agent.findMany(),
    prisma.officeService.findMany({ where: { officeId } }),
  ]);
  const agentBy = new Map(agents.map((a) => [a.serviceType, a]));
  const enabled = new Set(
    officeServices.filter((s) => s.enabled).map((s) => s.serviceType)
  );
  // Offices piloting a call type can run it while it's still in beta.
  const pilot = new Set(officeServices.filter((s) => s.pilot).map((s) => s.serviceType));

  return SERVICE_ORDER.map((key) => {
    const agent = agentBy.get(key);
    const pack = packFor(key);
    // A pack is the source of truth for what a call type is and how many skills
    // it grades; SERVICE_META still covers the ones not built yet.
    const skills = pack
      ? pack.rubric.skills.length
      : Array.isArray(agent?.rubricSkills)
        ? (agent!.rubricSkills as unknown[]).length
        : 0;
    const open = agent?.status === "LIVE" || (agent?.status === "BETA" && pilot.has(key));
    const live = open && enabled.has(key);
    return {
      key,
      name: pack?.name ?? SERVICE_META[key].name,
      desc: pack?.blurb ?? SERVICE_META[key].desc,
      value: pack?.caseValue ?? SERVICE_META[key].value,
      skills,
      live,
      beta: agent?.status === "BETA" && pilot.has(key),
      // "Pick your lead" options (null = surprise only).
      leadChoices: live ? leadChoiceOptions(key) : null,
    };
  });
}

// ---------- skill snapshot from an evaluation ----------
type SkillRow = { skillKey: string; score: number; tier: SkillTierKey; name: string };

function evalSkills(skills: { skillKey: string; score: unknown }[]): SkillRow[] {
  return skills.map((s) => ({
    skillKey: s.skillKey,
    score: Number(s.score),
    tier: skillTier(s.skillKey),
    name: skillName(s.skillKey),
  }));
}

// ---------- setter dashboard ----------
// ============================================================================
// Time-windowed setter analytics. Aggregates over a date range (not the latest
// call), compares to the immediately-preceding equal window, and EXCLUDES calls
// under a minute or with no rubric (hang-ups/interruptions don't count).
// ============================================================================
export type AnalyticsRange = { from: Date; to: Date };
const ANALYTICS_MIN_DURATION = 60;

const RANGE_LABEL: Record<string, string> = {
  "30d": "Last 30 days",
  month: "This month",
  lastmonth: "Last month",
  "60d": "Last 60 days",
  "3m": "Last 3 months",
  "6m": "Last 6 months",
  all: "All time",
  custom: "Custom range",
};

// Resolve a timeframe from URL search params (shared by the setter Progress page
// and the office team-member page). Default = this calendar month, matching the
// dashboard's "skill level · this month" so the same setter reads identically
// across the setter and office-manager views.
export function resolveAnalyticsRange(sp: { range?: string; from?: string; to?: string }): {
  key: string;
  range: AnalyticsRange;
  label: string;
} {
  const now = new Date();
  const key = sp.range ?? "month";
  if (key === "month") return { key, range: { from: new Date(now.getFullYear(), now.getMonth(), 1), to: now }, label: RANGE_LABEL.month };
  if (key === "lastmonth") {
    const from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const to = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, -1); // last instant of previous month
    return { key, range: { from, to }, label: RANGE_LABEL.lastmonth };
  }
  if (key === "all") return { key, range: { from: new Date(2000, 0, 1), to: now }, label: RANGE_LABEL.all };
  if (key === "custom" && sp.from) {
    const from = new Date(sp.from);
    const to = sp.to ? new Date(sp.to + "T23:59:59") : now;
    return { key, range: { from, to }, label: RANGE_LABEL.custom };
  }
  const days = key === "3m" ? 90 : key === "6m" ? 180 : key === "60d" ? 60 : 30;
  const norm = key === "3m" || key === "6m" || key === "60d" ? key : "30d";
  return { key: norm, range: { from: new Date(now.getTime() - days * 86400_000), to: now }, label: RANGE_LABEL[norm] };
}

type SessionWithEval = {
  startedAt: Date;
  durationSeconds: number | null;
  personaSeed: unknown;
  id: string;
  evaluation: { overallScore: unknown; skills: { skillKey: string; score: unknown }[] } | null;
};
function isRealScored(s: SessionWithEval): boolean {
  return (
    !!s.evaluation &&
    (s.evaluation.skills?.length ?? 0) > 0 &&
    (s.durationSeconds ?? 0) >= ANALYTICS_MIN_DURATION &&
    s.evaluation.overallScore != null
  );
}
const shortDate = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

const SKILL_PALETTE = ["#a78bfa", "#fbbf24", "#fb7185", "#60a5fa", "#f472b6", "#22d3ee", "#f59e0b", "#c084fc"];

export async function getSetterAnalytics(
  setterId: string,
  current: AnalyticsRange,
  prior: AnalyticsRange | null,
  opts: { allSkills?: boolean } = {}
) {
  const earliest = prior && prior.from < current.from ? prior.from : current.from;
  const sessions = await prisma.session.findMany({
    // kind PRACTICE: real (LIVE) calls are analyzed separately, never in practice analytics
    where: { setterId, kind: "PRACTICE", status: "SCORED", startedAt: { gte: earliest, lte: current.to } },
    orderBy: { startedAt: "asc" },
    include: { evaluation: { omit: { rawPayload: true }, include: { skills: true } } },
  });
  const real = sessions.filter(isRealScored);
  const inR = (s: { startedAt: Date }, r: AnalyticsRange) => s.startedAt >= r.from && s.startedAt <= r.to;
  const cur = real.filter((s) => inR(s, current));
  const pri = prior ? real.filter((s) => inR(s, prior)) : [];

  const order = rubricFor("IMPLANT").map((s) => s.key);
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const skillAvgMap = (set: typeof cur) => {
    const sums = new Map<string, { t: number; n: number }>();
    for (const s of set) for (const sk of s.evaluation!.skills) {
      const c = sums.get(sk.skillKey) ?? { t: 0, n: 0 };
      c.t += Number(sk.score);
      c.n++;
      sums.set(sk.skillKey, c);
    }
    const m = new Map<string, number>();
    for (const [k, v] of sums) m.set(k, v.t / v.n);
    return m;
  };
  const curSkill = skillAvgMap(cur);
  const priSkill = skillAvgMap(pri);
  const skillIn = (s: typeof cur[number], key: string) => {
    const sk = s.evaluation!.skills.find((x) => x.skillKey === key);
    return sk ? Number(sk.score) : null;
  };

  const overallAvg = Number(mean(cur.map((s) => Number(s.evaluation!.overallScore))).toFixed(1));
  const overallPrev = Number(mean(pri.map((s) => Number(s.evaluation!.overallScore))).toFixed(1));
  const hasPrior = pri.length > 0;
  const overallDelta = hasPrior ? Number((overallAvg - overallPrev).toFixed(1)) : 0;

  const perSkill = order
    .filter((k) => curSkill.has(k))
    .map((k) => {
      const score = Number(curSkill.get(k)!.toFixed(1));
      const prev = priSkill.has(k) ? Number(priSkill.get(k)!.toFixed(1)) : null;
      const spark = cur.map((s) => skillIn(s, k)).filter((v): v is number => v != null).slice(-6);
      return { key: k, name: skillName(k), tier: skillTier(k), score, prev, delta: prev != null ? Number((score - prev).toFixed(1)) : 0, spark };
    });

  const best = perSkill.reduce<(typeof perSkill)[number] | null>((m, s) => (!m || s.score > m.score ? s : m), null);
  const focus = perSkill.reduce<(typeof perSkill)[number] | null>((m, s) => (!m || s.score < m.score ? s : m), null);
  let mostImproved: { name: string; delta: number } | null = null;
  for (const s of perSkill) {
    if (s.prev == null) continue;
    if (!mostImproved || s.delta > mostImproved.delta) mostImproved = { name: s.name, delta: s.delta };
  }

  // chart series. Default = overall + top + the two lowest (focused). allSkills =
  // overall + every rubric skill (the office team-member view).
  const series: { key: string; name: string; color: string }[] = [{ key: "overall", name: "Overall", color: "#34d399" }];
  if (opts.allSkills) {
    perSkill.forEach((s, i) => series.push({ key: s.key, name: s.name, color: SKILL_PALETTE[i % SKILL_PALETTE.length] }));
  } else {
    const byScore = [...perSkill].sort((a, b) => a.score - b.score);
    const lowest = byScore.slice(0, 2);
    const top = byScore[byScore.length - 1];
    if (top && !lowest.some((l) => l.key === top.key)) series.push({ key: top.key, name: top.name, color: "#a78bfa" });
    const focusColors = ["#fbbf24", "#fb7185"];
    lowest.forEach((l, i) => series.push({ key: l.key, name: l.name, color: focusColors[i] ?? "#94a3b8" }));
  }

  const points = cur.map((s, i) => {
    const p: Record<string, number | string | null> = {
      label: i === cur.length - 1 ? "Now" : shortDate(s.startedAt),
      overall: Number(Number(s.evaluation!.overallScore).toFixed(1)),
    };
    for (const sr of series) {
      if (sr.key === "overall") continue;
      p[sr.key] = skillIn(s, sr.key);
    }
    return p;
  });

  const universal = perSkill.filter((s) => s.tier === "universal").map((s) => ({ key: s.key, name: s.name.split(" ")[0], value: s.score }));
  const weekAgo = new Date(Date.now() - 7 * 86400_000);

  return {
    reps: cur.length,
    repsThisWeek: cur.filter((s) => s.startedAt >= weekAgo).length,
    hours: cur.reduce((a, s) => a + (s.durationSeconds ?? 0), 0) / 3600,
    overallAvg,
    overallPrev,
    overallDelta,
    hasPrior,
    perSkill,
    best,
    focus,
    mostImproved,
    series,
    points,
    universal,
  };
}

// First-run checklist for an invited setter — the core loop (rep → score →
// coaching), not account setup. Auto-completes from real activity; hides when done.
export async function getSetterOnboarding(setterId: string) {
  const [practiceCount, scoredCount, coachCount] = await Promise.all([
    prisma.session.count({ where: { setterId, kind: "PRACTICE" } }),
    prisma.session.count({ where: { setterId, kind: "PRACTICE", status: "SCORED", evaluation: { isNot: null } } }),
    prisma.session.count({ where: { setterId, kind: "COACH" } }),
  ]);
  const steps = [
    { key: "rep", label: "Run your first practice call", desc: "Talk to a realistic AI patient — no real leads at risk", href: "/practice", cta: "Start", done: practiceCount >= 1 },
    { key: "score", label: "See your first score", desc: "Get graded on all 8 skills, with coaching notes", href: "/progress", cta: "View", done: scoredCount >= 1 },
    { key: "setty", label: "Get coached by Setty", desc: "Ask Setty to break down a call and what to fix next", href: "/coach", cta: "Coach me", done: coachCount >= 1 },
  ];
  return { steps, doneCount: steps.filter((s) => s.done).length, allDone: steps.every((s) => s.done) };
}

export async function getSetterHome(user: {
  id: string;
  officeId: string | null;
  firstName: string | null;
}) {
  const officeId = user.officeId!;
  const [allowance, sessions, board, rec] = await Promise.all([
    getAllowance(officeId),
    prisma.session.findMany({
      where: { setterId: user.id, kind: "PRACTICE", status: "SCORED" },
      orderBy: { startedAt: "desc" },
      take: 8,
      include: { evaluation: { omit: { rawPayload: true }, include: { skills: true } } },
    }),
    prisma.leaderboardEntry.findMany({
      where: { scope: "OFFICE", officeId, serviceType: "IMPLANT" },
      orderBy: { rank: "asc" },
    }),
    prisma.recommendation.findFirst({
      where: { setterId: user.id, status: "ACTIVE" },
      orderBy: { createdAt: "desc" },
      include: { training: true },
    }),
  ]);

  // Recent list — real scored sessions only (≥1 min, has rubric), with the
  // session-to-session delta for the row.
  const realSessions = sessions.filter(isRealScored);
  const chron = [...realSessions].reverse(); // oldest -> newest
  const scoreOf = (s: (typeof sessions)[number]) =>
    s.evaluation?.overallScore != null ? Number(s.evaluation.overallScore) : 0;
  const recent = realSessions.map((s) => {
    const idx = chron.findIndex((x) => x.id === s.id);
    const prev = idx > 0 ? scoreOf(chron[idx - 1]) : null;
    const cur = scoreOf(s);
    return {
      id: s.id,
      persona: (s.personaSeed as { persona?: string } | null)?.persona ?? "Practice lead",
      when: s.startedAt,
      durationSeconds: s.durationSeconds ?? 0,
      score: cur,
      delta: prev != null ? Number((cur - prev).toFixed(1)) : 0,
    };
  });

  // Skill level = THIS MONTH's average vs LAST MONTH (period aggregate, not the
  // last call), so it reflects sustained progress instead of one noisy session.
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const month = await getSetterAnalytics(user.id, { from: monthStart, to: now }, { from: prevMonthStart, to: monthStart });
  const skills = month.perSkill;
  const avg = month.overallAvg;
  const best = month.best;
  const focus = month.focus;

  // leaderboard names
  const subjectIds = board.map((b) => b.subjectId);
  const people = await prisma.user.findMany({
    where: { id: { in: subjectIds } },
    select: { id: true, firstName: true, lastName: true },
  });
  const peopleBy = new Map(people.map((p) => [p.id, p]));
  const leaderboard = board.map((b) => {
    const p = peopleBy.get(b.subjectId);
    return {
      rank: b.rank,
      name: fullName(p?.firstName, p?.lastName),
      initials: initialsOf(p?.firstName, p?.lastName),
      score: Number(b.value),
      movement: b.movement,
      me: b.subjectId === user.id,
      top: b.rank === 1,
    };
  });
  const myRank = leaderboard.find((l) => l.me)?.rank ?? null;

  // sessions this week
  const weekAgo = new Date(Date.now() - 7 * 86400_000);
  const sessionsThisWeek = recent.filter((r) => r.when >= weekAgo).length;

  return {
    firstName: user.firstName ?? "there",
    allowance,
    recent,
    skills,
    avg,
    avgDelta: month.overallDelta,
    best,
    focus,
    leaderboard,
    myRank,
    sessionsThisWeek,
    recommendation: rec
      ? { training: rec.training.title, mins: rec.training.length, why: rec.reason }
      : null,
  };
}

// ---------- setter progress ----------
// `range` is the selected window; we always compare to the immediately-preceding
// equal-length window (so "this month vs last month" etc. just works).
// officeId is nullable: a call-center agent has no home office, and their
// progress (analytics + sessions) is entirely setterId-scoped. The allowance is
// office-only (and unused by the progress page), so it's zero for agents.
export async function getSetterProgress(userId: string, officeId: string | null, range?: AnalyticsRange) {
  const now = new Date();
  const current: AnalyticsRange = range ?? { from: new Date(now.getTime() - 30 * 86400_000), to: now };
  const len = current.to.getTime() - current.from.getTime();
  const prior: AnalyticsRange = { from: new Date(current.from.getTime() - len), to: current.from };

  const [a, allowance, periodSessions] = await Promise.all([
    getSetterAnalytics(userId, current, prior, { allSkills: true }),
    officeId ? getAllowance(officeId) : Promise.resolve({ purchasedMin: 0, usedMin: 0, remainingMin: 0, remainingSeconds: 0 }),
    prisma.session.findMany({
      where: { setterId: userId, kind: "PRACTICE", status: "SCORED", startedAt: { gte: current.from, lte: current.to } },
      orderBy: { startedAt: "desc" },
      include: { evaluation: { omit: { rawPayload: true }, include: { skills: true } } },
    }),
  ]);

  // Clickable session list for this period (newest first) with session-to-session delta.
  const realPeriod = periodSessions.filter(isRealScored);
  const chron = [...realPeriod].reverse();
  const scoreOf = (s: (typeof periodSessions)[number]) => (s.evaluation?.overallScore != null ? Number(s.evaluation.overallScore) : 0);
  const sessions = realPeriod.map((s) => {
    const idx = chron.findIndex((x) => x.id === s.id);
    const prev = idx > 0 ? scoreOf(chron[idx - 1]) : null;
    const cur = scoreOf(s);
    return {
      id: s.id,
      persona: (s.personaSeed as { persona?: string } | null)?.persona ?? "Practice lead",
      when: s.startedAt,
      durationSeconds: s.durationSeconds ?? 0,
      score: cur,
      delta: prev != null ? Number((cur - prev).toFixed(1)) : 0,
      showRate: callShowRate((s.evaluation?.skills ?? []).map((k) => ({ skillKey: k.skillKey, score: Number(k.score) }))),
    };
  });

  return {
    points: a.points,
    series: a.series,
    universal: a.universal,
    snapshot: a.perSkill,
    sessions,
    stats: {
      overallAvg: a.overallAvg,
      overallDelta: a.overallDelta,
      hasPrior: a.hasPrior,
      mostImproved: a.mostImproved,
      totalReps: a.reps,
      repsThisWeek: a.repsThisWeek,
      practiceHours: a.hours,
    },
    allowance,
  };
}

// ---------- setter trainings ----------
export async function getSetterTrainings(userId: string) {
  const [recs, trainings] = await Promise.all([
    prisma.recommendation.findMany({
      where: { setterId: userId, status: { in: ["ACTIVE", "COMPLETED"] } },
      orderBy: { createdAt: "desc" },
      include: { training: true },
    }),
    prisma.training.findMany({ where: { status: "PUBLISHED", category: "SETTER" } }),
  ]);

  const recByTraining = new Map(recs.map((r) => [r.trainingId, r]));

  // Resolve a training's playable asset: external link as-is, uploaded file via
  // the auth-gated asset route, or none.
  const asset = (id: string, ref: string | null, thumb?: string | null) => {
    const external = !!ref && /^https?:\/\//i.test(ref);
    return { hasAsset: !!ref, external, assetUrl: ref ? (external ? ref : `/api/trainings/${id}/asset`) : null, thumbUrl: thumb ? `/api/trainings/${id}/asset?kind=thumb` : null };
  };

  const recommended = recs
    .filter((r) => r.training.type === "VIDEO")
    .map((r) => ({
      id: r.training.id,
      title: r.training.title,
      mins: r.training.length,
      skill: skillName(r.skillKey),
      why: r.reason,
      status: r.status === "COMPLETED" ? "done" : "new",
      ...asset(r.training.id, r.training.assetRef, r.training.thumbRef),
    }));

  const recommendedIds = new Set(recommended.map((r) => r.id));

  const videos = trainings
    .filter((t) => t.type === "VIDEO" && !recommendedIds.has(t.id))
    .map((t) => ({
      id: t.id,
      title: t.title,
      mins: t.length,
      skill: t.targetSkillKey ? skillName(t.targetSkillKey) : "All skills",
      why: t.description ?? "Sharpen a core skill.",
      status: recByTraining.get(t.id)?.status === "COMPLETED" ? "done" : "start",
      ...asset(t.id, t.assetRef, t.thumbRef),
    }));

  const workbooks = trainings
    .filter((t) => t.type === "WORKBOOK")
    .map((t) => ({
      id: t.id,
      title: t.title,
      pages: t.length,
      done: 0,
      desc: t.description ?? "",
      tag: t.targetSkillKey ? skillName(t.targetSkillKey) : "Core",
      ...asset(t.id, t.assetRef, t.thumbRef),
    }));

  return { recommended, videos, workbooks };
}

// Operations assets — videos & documents for office/group admins (not setters).
export async function getOperationsAssets() {
  const rows = await prisma.training.findMany({
    where: { status: "PUBLISHED", category: "OPERATIONS" },
    orderBy: [{ type: "asc" }, { title: "asc" }],
  });
  return rows.map((t) => {
    const ref = t.assetRef;
    const external = !!ref && /^https?:\/\//i.test(ref);
    return {
      id: t.id,
      title: t.title,
      desc: t.description ?? "",
      type: t.type as "VIDEO" | "WORKBOOK",
      length: t.length,
      hasAsset: !!ref,
      external,
      assetUrl: ref ? (external ? ref : `/api/trainings/${t.id}/asset`) : null,
      thumbUrl: t.thumbRef ? `/api/trainings/${t.id}/asset?kind=thumb` : null,
    };
  });
}

// ---------- office service catalog ----------
export async function getOfficeCatalog(officeId: string) {
  const [agents, officeServices, office] = await Promise.all([
    prisma.agent.findMany(),
    prisma.officeService.findMany({ where: { officeId } }),
    prisma.office.findUnique({ where: { id: officeId } }),
  ]);
  const agentBy = new Map(agents.map((a) => [a.serviceType, a]));
  const enabled = new Set(officeServices.filter((s) => s.enabled).map((s) => s.serviceType));

  const services = SERVICE_ORDER.map((key) => {
    const agent = agentBy.get(key);
    // Same names and descriptions as the practice page: the pack's, where there is one.
    const pack = packFor(key);
    return {
      key,
      name: pack?.name ?? SERVICE_META[key].name,
      desc: pack?.blurb ?? SERVICE_META[key].desc,
      live: agent?.status === "LIVE",
      enabled: enabled.has(key),
    };
  });

  return {
    services,
    profile: {
      name: office?.name ?? "",
      city: office?.city ?? "",
      offerFraming: office?.offerFraming ?? "",
      appointmentFraming: office?.appointmentFraming ?? "",
      depositPolicy: office?.depositPolicy ?? "",
    },
  };
}

// ---------- office billing ----------
export async function getOfficeBilling(officeId: string) {
  const { getStripe, isStripeConfigured } = await import("@/lib/stripe");
  const { getPlatformConfig } = await import("@/lib/config");
  const cfg = await getPlatformConfig();
  const accessMonthly = cfg.accessMonthly;

  const [balance, subscription, office] = await Promise.all([
    getMinuteBalance(officeId),
    prisma.subscription.findUnique({ where: { officeId } }),
    prisma.office.findUnique({ where: { id: officeId } }),
  ]);

  // Recent invoices from Stripe (access charges + minute purchases) when wired up.
  let invoices: { date: string; desc: string; amount: string; status: string; url: string | null }[] = [];
  const customerId = subscription?.stripeCustomerId ?? office?.stripeCustomerId;
  if (isStripeConfigured() && customerId) {
    try {
      const list = await getStripe().invoices.list({ customer: customerId, limit: 8 });
      invoices = list.data.map((inv) => ({
        date: new Date((inv.created ?? 0) * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
        desc: inv.lines.data[0]?.description ?? "SetMo",
        amount: `$${((inv.amount_paid ?? inv.amount_due ?? 0) / 100).toFixed(2)}`,
        status: inv.status === "paid" ? "Paid" : (inv.status ?? "—"),
        url: inv.hosted_invoice_url ?? null,
      }));
    } catch {
      invoices = [];
    }
  }

  const active = subscription?.status === "ACTIVE";
  const plan = subscription?.plan === "ANNUAL" ? "annual" : "monthly";
  const accountDiscountPct = active ? (plan === "annual" ? cfg.annualTokenDiscountPct : cfg.monthlyTokenDiscountPct) : 0;

  // Sign-up promo (for not-yet-activated offices): bonus tokens per plan + the
  // deadline label, rendered on the activation card. Null once subscribed/ended,
  // and suppressed for offices that already consumed their one-per-office grant
  // (e.g. canceled → reactivating) so we never advertise an undeliverable bonus.
  const { promoInfo } = await import("@/lib/config");
  const { hasSignupBonusGrant } = await import("@/lib/usage");
  const promo = !active && !(await hasSignupBonusGrant(officeId)) ? promoInfo(cfg) : null;
  // A free trial (an account SetMo staff set up): how long it has, or that it ended.
  const { getTrialInfo } = await import("@/lib/trials");
  const trialInfo = active ? null : await getTrialInfo(officeId);
  const trial = trialInfo && !trialInfo.activated ? { label: trialInfo.label, daysLeft: trialInfo.daysLeft, ended: trialInfo.ended } : null;

  return {
    promo,
    trial,
    balance,
    accessMonthly,
    annualAccess: Math.round(accessMonthly * 10 * 100) / 100, // 2 months free
    subscribed: active,
    accessStatus: subscription?.status ?? null,
    plan: plan as "monthly" | "annual",
    accountDiscountPct,
    monthlyDiscountPct: cfg.monthlyTokenDiscountPct,
    annualDiscountPct: cfg.annualTokenDiscountPct,
    autoTopUp: office?.autoTopUp ?? false,
    topUpMinutes: await lastPurchasedMinutes(officeId),
    nextInvoiceDate: subscription?.currentPeriodEnd
      ? subscription.currentPeriodEnd.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
      : null,
    invoices,
  };
}

// ---------- office leaderboard ----------
export async function getOfficeLeaderboard(officeId: string, viewerId: string) {
  const board = await prisma.leaderboardEntry.findMany({
    where: { scope: "OFFICE", officeId, serviceType: "IMPLANT" },
    orderBy: { rank: "asc" },
  });
  const people = await prisma.user.findMany({
    where: { id: { in: board.map((b) => b.subjectId) } },
    select: { id: true, firstName: true, lastName: true },
  });
  const by = new Map(people.map((p) => [p.id, p]));
  return board.map((b) => {
    const p = by.get(b.subjectId);
    return {
      rank: b.rank,
      name: fullName(p?.firstName, p?.lastName),
      initials: initialsOf(p?.firstName, p?.lastName),
      score: Number(b.value),
      movement: b.movement,
      me: b.subjectId === viewerId,
      top: b.rank === 1,
    };
  });
}

/** The office-ranked board computed live over demo offices only, in the same
 *  shape as the materialized GLOBAL rows (same scoring rule as the real board). */
async function demoGlobalBoard(): Promise<{ subjectId: string; rank: number; value: number; movement: number }[]> {
  const sessions = await prisma.session.findMany({
    where: {
      serviceType: "IMPLANT",
      kind: "PRACTICE",
      status: "SCORED",
      isAudit: false,
      callCenterOrgId: null,
      office: { OR: [{ isDemo: true }, { organization: { isDemo: true } }] },
      evaluation: { isNot: null },
    },
    select: { officeId: true, evaluation: { select: { overallScore: true } } },
  });
  const byOffice = new Map<string, number[]>();
  for (const s of sessions) {
    if (s.evaluation?.overallScore == null) continue;
    const arr = byOffice.get(s.officeId) ?? [];
    arr.push(Number(s.evaluation.overallScore));
    byOffice.set(s.officeId, arr);
  }
  return [...byOffice.entries()]
    .map(([subjectId, scores]) => ({ subjectId, value: scores.reduce((a, b) => a + b, 0) / scores.length }))
    .sort((a, b) => b.value - a.value)
    .map((r, i) => ({ ...r, rank: i + 1, movement: 0 }));
}

/** The materialized GLOBAL rows, kept to offices that are current clients right
 *  now and re-ranked. The cron already ranks only those (recomputeGlobalLeaderboard,
 *  same rule as accessState in usage.ts); this re-check means an office whose
 *  access lapsed since the last 15-minute rebuild drops off at once. */
async function realGlobalBoard(): Promise<{ subjectId: string; rank: number; value: number; movement: number }[]> {
  const rows = await prisma.leaderboardEntry.findMany({
    where: { scope: "GLOBAL", serviceType: "IMPLANT" },
    orderBy: { rank: "asc" },
    select: { subjectId: true, rank: true, value: true, movement: true },
  });
  const current = await prisma.office.findMany({
    where: {
      id: { in: rows.map((r) => r.subjectId) },
      isProspect: false,
      isDemo: false,
      OR: [{ organizationId: null }, { organization: { isDemo: false } }],
      subscription: { status: { in: ["ACTIVE", "PAST_DUE"] } },
    },
    select: { id: true },
  });
  const keep = new Set(current.map((o) => o.id));
  return rows.filter((r) => keep.has(r.subjectId)).map((r, i) => ({ ...r, rank: i + 1 }));
}

// ---------- global leaderboard (privacy: office standings, de-identified) ----------
// Comparisons across customers use de-identified data (Terms §10): the viewer's
// own practice keeps its name, and every other practice is "Practice #<rank>",
// with no name, city, group or initials. A short board would still give practices
// away (with two ranked, the other row can only be one practice), so it stays
// empty until at least this many practices rank.
const GLOBAL_BOARD_MIN_PRACTICES = 5;

export async function getGlobalLeaderboard(viewerOfficeId: string | null) {
  // A demo account sees a board of demo accounts only. Two reasons: demo offices
  // are kept off the real board, and a partner demoing to a prospect must never
  // put real customers on screen.
  const mine = viewerOfficeId
    ? await prisma.office.findUnique({
        where: { id: viewerOfficeId },
        select: { name: true, city: true, isDemo: true, organization: { select: { name: true, isDemo: true } } },
      })
    : null;
  const viewerIsDemo = Boolean(mine?.isDemo || mine?.organization?.isDemo);
  const board = viewerIsDemo ? await demoGlobalBoard() : await realGlobalBoard();
  if (board.length < GLOBAL_BOARD_MIN_PRACTICES) return [];

  const officeInitials = (name: string) =>
    name
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() ?? "")
      .join("") || "?";

  return board.map((b) => {
    const own = mine != null && b.subjectId === viewerOfficeId;
    return {
      rank: b.rank,
      name: own ? mine.name : `Practice #${b.rank}`,
      sub: own ? (mine.organization?.name ?? mine.city ?? "Independent") : "",
      initials: own ? officeInitials(mine.name) : "",
      anonymous: !own,
      score: Number(b.value),
      movement: b.movement,
      me: own,
      top: b.rank === 1,
    };
  });
}

// ---------- shared (public, by token) ----------
export async function getSharedRecording(token: string) {
  const session = await prisma.session.findUnique({
    where: { shareToken: token },
    include: { evaluation: { include: { skills: true } }, setter: true, office: true },
  });
  if (!session || !session.evaluation || !session.shareToken) return null;
  // Real (LIVE) patient calls are never publicly viewable, even if a token
  // somehow exists — the share route also refuses to mint one.
  if (session.kind === "LIVE") return null;

  const e = session.evaluation;
  // Order by the rubric this call was GRADED on, not whatever the service uses
  // today — an old call keeps reading the way it was scored.
  const order = rubricForEvaluation(e.rubricId).map((s) => s.key);
  const skills = evalSkills(e.skills).sort((a, b) => order.indexOf(a.skillKey) - order.indexOf(b.skillKey));

  const raw = e.rawPayload as { data?: { transcript?: unknown[] } } | null;
  const transcript = ((raw?.data?.transcript ?? []) as { role?: string; message?: string | null; time_in_call_secs?: number }[])
    .filter((t) => typeof t.message === "string" && t.message.trim().length > 0)
    .map((t) => ({ speaker: t.role === "user" ? ("you" as const) : ("lead" as const), text: (t.message as string).trim(), t: t.time_in_call_secs ?? 0 }));

  return {
    token,
    sessionId: session.id,
    setterName: fullName(session.setter?.firstName, session.setter?.lastName),
    officeName: session.office?.name ?? "",
    service: SERVICE_META[session.serviceType as ServiceKey].name,
    persona: (session.personaSeed as { persona?: string } | null)?.persona ?? "Practice lead",
    durationSeconds: session.durationSeconds ?? 0,
    when: session.startedAt,
    score: e.overallScore != null ? Number(e.overallScore) : 0,
    tooShort: e.overallScore == null && skills.length === 0,
    narrative: e.narrative ?? "",
    skills,
    wins: (e.wins as string[] | null) ?? [],
    misses: (e.misses as string[] | null) ?? [],
    phrases: (e.replacementPhrases as { from: string; to: string }[] | null) ?? [],
    transcript,
    audioAvailable: Boolean(session.audioPath),
  };
}

// ---------- saved recordings (Library) ----------
export async function getSavedRecordings(user: { id: string; role: string; activeRole?: string; officeId: string | null }) {
  // The role the user is acting as (multi-role users switch hats).
  const isAdmin = ["OFFICE_ADMIN", "GROUP_ADMIN", "PLATFORM_ADMIN"].includes(user.activeRole ?? user.role);
  const where = isAdmin
    ? { officeId: user.officeId ?? "", saved: true, kind: "PRACTICE" as const }
    : { setterId: user.id, saved: true, kind: "PRACTICE" as const };

  const sessions = await prisma.session.findMany({
    where,
    orderBy: { savedAt: "desc" },
    include: { evaluation: { select: { overallScore: true } }, setter: true },
  });

  return sessions.map((s) => ({
    id: s.id,
    persona: (s.personaSeed as { persona?: string } | null)?.persona ?? "Practice lead",
    service: SERVICE_META[s.serviceType as ServiceKey].name,
    score: s.evaluation?.overallScore != null ? Number(s.evaluation.overallScore) : null,
    when: s.savedAt ?? s.startedAt,
    durationSeconds: s.durationSeconds ?? 0,
    setterName: fullName(s.setter?.firstName, s.setter?.lastName),
    shared: Boolean(s.shareToken),
    shareToken: s.shareToken,
    audioAvailable: Boolean(s.audioPath),
    showSetter: isAdmin,
  }));
}

// ---------- session result ----------
type ResultViewer = {
  id: string;
  role: string;
  activeRole?: string;
  officeId: string | null;
  organizationId?: string | null;
  callCenterPodId?: string | null;
  memberships?: { role: string; scopeType: string; scopeId: string | null }[]; // a floor manager's extra pods
};

export async function getSessionResult(sessionId: string, viewer: ResultViewer, opts: { hydrateAudio?: boolean } = {}) {
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include: { evaluation: { include: { skills: true } }, setter: true, office: { select: { organizationId: true } } },
  });
  // The transcript is captured (evaluation row created) before scoring finishes;
  // only treat the call as ready once it's actually been scored.
  if (!session || !session.evaluation || !session.evaluation.scoredAt) return null;
  // Permissions follow the role the viewer is ACTING as, not their primary role —
  // a multi-role user (e.g. a partner demoing as office admin) switches hats.
  const role = viewer.activeRole ?? viewer.role;

  // The setter owns their call; office admins may view any call in their office;
  // a GROUP_ADMIN any call in their organization's offices (the group drill-in
  // links across the whole org); platform admins any call.
  const isOwner = session.setterId === viewer.id;
  const isOfficeManager = ["OFFICE_ADMIN", "GROUP_ADMIN", "PLATFORM_ADMIN"].includes(role) && session.officeId === viewer.officeId;
  const isPlatform = role === "PLATFORM_ADMIN";
  const isGroupView = Boolean(
    role === "GROUP_ADMIN" && viewer.organizationId && session.office?.organizationId === viewer.organizationId
  );
  // A call-center senior manager can view any of the call center's agent calls; a
  // floor manager only the agents in a pod they run.
  const setterPod = session.setter?.callCenterPodId ?? null;
  const isCallCenterView = Boolean(
    session.callCenterOrgId &&
    viewer.organizationId &&
    viewer.organizationId === session.callCenterOrgId &&
    (role === "CALL_CENTER_ADMIN" ||
      (role === "CALL_CENTER_MANAGER" && setterPod != null && heldPodIds({ role: viewer.role, callCenterPodId: viewer.callCenterPodId ?? null, memberships: viewer.memberships }).includes(setterPod)))
  );
  // A Multi Practice Admin may view calls for any office in their assigned set —
  // membership PLUS the office still belonging to their org (fail-closed, matching
  // mpaOfficeIds' re-validation).
  const isMpaView =
    role === "MULTI_PRACTICE_ADMIN" &&
    Boolean(viewer.organizationId && session.office?.organizationId === viewer.organizationId) &&
    Boolean(await prisma.membership.findFirst({ where: { userId: viewer.id, role: "MULTI_PRACTICE_ADMIN", scopeType: "OFFICE", scopeId: session.officeId } }));
  const canView = isOwner || isOfficeManager || isPlatform || isGroupView || isCallCenterView || isMpaView;
  if (!canView) return null;

  // Recover a missed recording on demand (results-page load only), so a call
  // with a conversation id but no stored audio still becomes listenable.
  const audioPath = opts.hydrateAudio ? await ensureRecording(session) : session.audioPath;

  const e = session.evaluation;
  const rubricKeys = rubricForEvaluation(e.rubricId).map((s) => s.key);
  const skills = evalSkills(e.skills).sort(
    (a, b) => rubricKeys.indexOf(a.skillKey) - rubricKeys.indexOf(b.skillKey)
  );

  // previous session score for "up from" (relative to the call's owner) —
  // compared within the SAME kind, so live calls trend against live calls.
  const prev = await prisma.session.findFirst({
    where: {
      setterId: session.setterId,
      kind: session.kind,
      status: "SCORED",
      startedAt: { lt: session.startedAt },
    },
    orderBy: { startedAt: "desc" },
    include: { evaluation: true },
  });

  // Transcript turns from the stored webhook payload.
  const raw = e.rawPayload as { data?: { transcript?: unknown[] } } | null;
  const rawTurns = (raw?.data?.transcript ?? []) as {
    role?: string;
    message?: string | null;
    time_in_call_secs?: number;
  }[];
  const transcript = rawTurns
    .filter((t) => typeof t.message === "string" && t.message.trim().length > 0)
    .map((t) => ({
      speaker: t.role === "user" ? ("you" as const) : ("lead" as const),
      text: (t.message as string).trim(),
      t: t.time_in_call_secs ?? 0,
    }));

  // A dropped call whose lead can still be called back keeps the lead's answers
  // back until the setter has either called them back or chosen feedback.
  const play = session.kind === "LIVE" ? null : await leadInPlay(session);
  const held = play?.inPlay ? play : null;

  return {
    sessionId: session.id,
    isOwner,
    setterName: fullName(session.setter?.firstName, session.setter?.lastName),
    service: SERVICE_META[session.serviceType as ServiceKey].name,
    persona: (session.personaSeed as { persona?: string } | null)?.persona ?? "Practice lead",
    durationSeconds: session.durationSeconds ?? 0,
    score: e.overallScore != null ? Number(e.overallScore) : 0,
    // Too short to score (under a minute, or only a line or two from the setter):
    // no score, no skills, and it doesn't count toward averages.
    tooShort: e.overallScore == null && skills.length === 0,
    prev: prev?.evaluation?.overallScore != null ? Number(prev.evaluation.overallScore) : null,
    showRate: callShowRate(skills.map((s) => ({ skillKey: s.skillKey, score: s.score }))),
    narrative: e.narrative ?? "",
    skills,
    wins: (e.wins as string[] | null) ?? [],
    misses: (e.misses as string[] | null) ?? [],
    phrases: (e.replacementPhrases as { from: string; to: string }[] | null) ?? [],
    personaCoaching: e.personaCoaching,
    nextScenario: e.recommendedNextScenario,
    transcript,
    audioAvailable: Boolean(audioPath),
    // Without a conversation id there's nothing to recover, so no recording is
    // coming (e.g. a seeded demo call) — the page shouldn't say "processing".
    audioPending: !audioPath && Boolean(session.elevenlabsConversationId),
    saved: session.saved,
    shareToken: session.shareToken,
    kind: session.kind,
    liveOutcome: (session.evaluation.liveOutcome ?? null) as import("@/lib/scorer").LiveOutcome | null,
    // Who the lead really was, and whether the setter got to it.
    reveal: session.kind === "LIVE" || held ? null : leadRevealFromSeed(session.personaSeed as Record<string, unknown> | null),
    revealCheck: held ? null : ((e.reveal ?? null) as import("@/lib/reveal").RevealCheck | null),
    revealHeld: held
      ? {
          name: leadRevealFromSeed(session.personaSeed as Record<string, unknown> | null)?.name ?? null,
          // "choice": this call dropped and waits on the setter (call back, or
          // see the answers); "callback": they called the lead back.
          waiting: held.canCallBack ? ("choice" as const) : ("callback" as const),
          until: held.until.toISOString(),
        }
      : null,
  };
}
