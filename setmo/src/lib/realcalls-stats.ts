// SetMo's use of the real-call box's numbers (RealCallStaffStat): per day, office
// and staff member, graded real calls and score sums for the skills every call
// type shares. No call content lives in SetMo; the calls themselves open from the
// box, on the Real calls screens.
//
// Used by the Team page (a Real calls column, calls not matched to anyone yet),
// the team-member page (real calls beside practice), training recommendations,
// and training impact (real-call recommendations are measured on real calls).
import { prisma } from "@/lib/db";
import { skillName, UNIVERSAL_SKILLS } from "@/lib/skills";
import type { AnalyticsRange } from "@/lib/queries";

/** The skills the box sends: the ones every call type's rubric has. */
export const REAL_SKILLS: readonly string[] = UNIVERSAL_SKILLS.map((s) => s.key);

const DAY_MS = 86_400_000;
const WEAK = 4.0; // as practice recommendations
const LOOKBACK_DAYS = 30;
const MIN_CALLS = 3;

const dayDate = (d: Date) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00.000Z`);
/** A period as whole days: from its first day through the day of its last instant. */
const daysOf = (range: AnalyticsRange) => ({ gte: dayDate(range.from), lte: dayDate(new Date(range.to.getTime() - 1)) });
const avgOf = (sum: number, n: number) => (n > 0 ? Math.round((sum / n) * 10) / 10 : 0);

type StatRow = { graded: number; overallSum: number; skillSums: unknown };
function addUp(rows: StatRow[]) {
  let graded = 0;
  let overallSum = 0;
  const skillSums: Record<string, number> = {};
  for (const r of rows) {
    graded += r.graded;
    overallSum += r.overallSum;
    for (const [k, v] of Object.entries((r.skillSums ?? {}) as Record<string, number>)) if (typeof v === "number") skillSums[k] = (skillSums[k] ?? 0) + v;
  }
  return { graded, overallSum, skillSums };
}

/** Whether real calls are on for an office: its own account, or its organization's. */
export async function realCallsOnForOffice(officeId: string): Promise<boolean> {
  const office = await prisma.office.findUnique({ where: { id: officeId }, select: { organizationId: true } });
  const ids = [officeId, office?.organizationId].filter((x): x is string => Boolean(x));
  return Boolean(await prisma.realCallAccount.findFirst({ where: { accountId: { in: ids }, enabled: true, baaSignedAt: { not: null } }, select: { id: true } }));
}

export type OfficeRealCalls = { graded: number; byStaff: Record<string, { graded: number; avg: number }>; unmatched: number };

/** An office's real calls over a period: per person, and how many aren't matched
 *  to anyone yet. Null when real calls aren't on for the office. */
export async function getOfficeRealCalls(officeId: string, range: AnalyticsRange): Promise<OfficeRealCalls | null> {
  if (!(await realCallsOnForOffice(officeId))) return null;
  const rows = await prisma.realCallStaffStat.findMany({ where: { officeId, day: daysOf(range) }, select: { staffUserId: true, graded: true, overallSum: true } });
  const sums = new Map<string, { n: number; s: number }>();
  let graded = 0;
  let unmatched = 0;
  for (const r of rows) {
    graded += r.graded;
    if (!r.staffUserId) {
      unmatched += r.graded;
      continue;
    }
    const t = sums.get(r.staffUserId) ?? { n: 0, s: 0 };
    t.n += r.graded;
    t.s += r.overallSum;
    sums.set(r.staffUserId, t);
  }
  const byStaff: OfficeRealCalls["byStaff"] = {};
  for (const [id, t] of sums) if (t.n > 0) byStaff[id] = { graded: t.n, avg: avgOf(t.s, t.n) };
  return { graded, byStaff, unmatched };
}

export type StaffRealCalls = { graded: number; avg: number; skills: { key: string; name: string; real: number; practice: number | null }[] };

/** One person's real calls over a period, each shared skill beside their practice
 *  score. Null when real calls aren't on for the office. */
export async function getStaffRealCalls(officeId: string, userId: string, range: AnalyticsRange, practice: { key: string; score: number }[]): Promise<StaffRealCalls | null> {
  if (!(await realCallsOnForOffice(officeId))) return null;
  const a = addUp(await prisma.realCallStaffStat.findMany({ where: { officeId, staffUserId: userId, day: daysOf(range) }, select: { graded: true, overallSum: true, skillSums: true } }));
  const practiceBy = new Map(practice.map((p) => [p.key, p.score]));
  return {
    graded: a.graded,
    avg: avgOf(a.overallSum, a.graded),
    skills: REAL_SKILLS.filter((k) => typeof a.skillSums[k] === "number").map((k) => ({ key: k, name: skillName(k), real: avgOf(a.skillSums[k], a.graded), practice: practiceBy.get(k) ?? null })),
  };
}

/** A person's average on one skill across real calls on days after `since`. */
export async function realCallSkillAverage(userId: string, skillKey: string, since: Date): Promise<number | null> {
  const rows = await prisma.realCallStaffStat.findMany({ where: { staffUserId: userId, day: { gt: dayDate(since) } }, select: { graded: true, skillSums: true } });
  let n = 0;
  let sum = 0;
  for (const r of rows) {
    const v = ((r.skillSums ?? {}) as Record<string, number>)[skillKey];
    if (typeof v === "number") {
      n += r.graded;
      sum += v;
    }
  }
  return n ? sum / n : null;
}

/** Training recommendations from real calls, like the practice ones: a shared skill
 *  averaging under 4.0 across at least 3 real calls in the last 30 days gets the
 *  published training for that skill, unless one is already assigned for it.
 *  Setters only. The baseline is the real-call average, so the training's impact
 *  is measured on real calls too. */
export async function refreshRealCallRecommendations(userIds: string[], now = new Date()): Promise<void> {
  if (!userIds.length) return;
  const people = await prisma.user.findMany({ where: { id: { in: userIds }, role: "SETTER", status: { not: "DISABLED" } }, select: { id: true } });
  for (const p of people) {
    const a = addUp(await prisma.realCallStaffStat.findMany({ where: { staffUserId: p.id, day: { gte: dayDate(new Date(now.getTime() - LOOKBACK_DAYS * DAY_MS)) } }, select: { graded: true, overallSum: true, skillSums: true } }));
    if (a.graded < MIN_CALLS) continue;
    const weak = REAL_SKILLS.filter((k) => typeof a.skillSums[k] === "number")
      .map((k) => ({ key: k, avg: a.skillSums[k] / a.graded }))
      .filter((w) => w.avg < WEAK)
      .sort((x, y) => x.avg - y.avg);
    for (const w of weak) {
      const training = await prisma.training.findFirst({ where: { targetSkillKey: w.key, status: "PUBLISHED" } });
      if (!training) continue;
      if (await prisma.recommendation.findFirst({ where: { setterId: p.id, skillKey: w.key, status: "ACTIVE" }, select: { id: true } })) continue;
      await prisma.recommendation.create({
        data: {
          setterId: p.id,
          trainingId: training.id,
          skillKey: w.key,
          reason: `your ${skillName(w.key).toLowerCase()} score has averaged ${w.avg.toFixed(1)} across ${a.graded} real calls in the last ${LOOKBACK_DAYS} days`,
          baselineScore: Math.round(w.avg * 100) / 100,
          baselineAt: now,
          status: "ACTIVE",
          fromRealCalls: true,
        },
      });
    }
  }
}
