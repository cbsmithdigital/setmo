import { prisma } from "@/lib/db";
import { personName } from "@/lib/format";

// Practice-pool usage by person and period, counted exactly the way the pool
// charges it (lib/usage getCallCenterBalance): every practice call and every
// minute of voice coaching on the center's pool, short or unscored calls
// included; never FAILED sessions, Setter Audit calls or real calls (LIVE).
// 1 token = 6 seconds of call time.

/** Call centers' "today" and "this week" (from Monday) start at midnight US
 *  Central until a center needs its own zone. (Adam, 2026-12-03: "Use central
 *  for their timezone.") */
export const CENTER_TIME_ZONE = "America/Chicago";

export const tokensFor = (seconds: number) => Math.round(seconds / 6);

export type UsageBucket = { seconds: number; tokens: number; minutes: number; calls: number; coaching: number };
export type UsagePeriods = { today: UsageBucket; week: UsageBucket; month: UsageBucket; all: UsageBucket };
export type PersonUsage = UsagePeriods & {
  id: string;
  name: string;
  email: string;
  role: string; // CALL_CENTER_ADMIN | CALL_CENTER_MANAGER | SETTER (or the role they have now, if they left)
  status: string;
  podId: string | null;
  podName: string;
  inCenter: boolean; // false: used the pool, then left this center
};
export type UsageGroup = UsagePeriods & { key: string; label: string };

const PERIODS = ["today", "week", "month", "all"] as const;

function bucket(seconds = 0, calls = 0, coaching = 0): UsageBucket {
  return { seconds, tokens: tokensFor(seconds), minutes: Math.round(seconds / 60), calls, coaching };
}
function emptyPeriods(): UsagePeriods {
  return { today: bucket(), week: bucket(), month: bucket(), all: bucket() };
}
/** Adds rows together. Tokens are the sum of the rows' tokens, which
 *  allocateTokens has already made add up to the exact total. */
export function sumPeriods(rows: UsagePeriods[]): UsagePeriods {
  const out = emptyPeriods();
  for (const p of PERIODS) {
    const s = rows.reduce((a, r) => ({ seconds: a.seconds + r[p].seconds, tokens: a.tokens + r[p].tokens, calls: a.calls + r[p].calls, coaching: a.coaching + r[p].coaching }), { seconds: 0, tokens: 0, calls: 0, coaching: 0 });
    out[p] = { ...s, minutes: Math.round(s.seconds / 60) };
  }
  return out;
}

/** Rounds each row's tokens so the rows add up to the total's rounding exactly
 *  (largest remainder), keeping a table's rows, groups and total in step with
 *  the pool's "Used". */
function allocateTokens(rows: UsagePeriods[]) {
  for (const p of PERIODS) {
    const exact = rows.map((r) => r[p].seconds / 6);
    const total = Math.round(exact.reduce((a, b) => a + b, 0));
    const floors = exact.map(Math.floor);
    let left = total - floors.reduce((a, b) => a + b, 0);
    const order = exact.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac);
    for (const { i } of order) {
      if (left <= 0) break;
      floors[i]++;
      left--;
    }
    rows.forEach((r, i) => (r[p].tokens = floors[i]));
  }
}

// ---- time zone: local midnight as a UTC instant, without a date library ----

function wallParts(t: Date, tz: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", weekday: "short",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(t);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { y: +get("year"), m: +get("month"), d: +get("day"), h: +get("hour"), min: +get("minute"), s: +get("second"), wd: get("weekday") };
}
/** How far the zone's wall clock is ahead of UTC at instant `t`, in ms. */
function offsetMs(t: number, tz: string) {
  const p = wallParts(new Date(t), tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(t / 1000) * 1000;
}
/** The instant of midnight on y-m-d in `tz` (month 1-12; day may overflow). */
function localMidnight(y: number, m: number, d: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - offsetMs(guess, tz);
  return new Date(guess - offsetMs(first, tz)); // second pass settles a DST change
}

/** Midnight today, Monday this week, and the 1st of this month, in `tz`. */
export function periodStarts(now = new Date(), tz = CENTER_TIME_ZONE) {
  const p = wallParts(now, tz);
  const sinceMonday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.wd);
  return {
    today: localMidnight(p.y, p.m, p.d, tz),
    week: localMidnight(p.y, p.m, p.d - Math.max(0, sinceMonday), tz),
    month: localMidnight(p.y, p.m, 1, tz),
  };
}

// ---- the queries ----

const poolSessions = (orgId: string) => ({
  callCenterOrgId: orgId,
  isAudit: false,
  kind: { not: "LIVE" as const },
  status: { not: "FAILED" as const },
  durationSeconds: { not: null },
});

async function grouped(orgId: string, since: Date | null, setterIds?: string[]) {
  return prisma.session.groupBy({
    by: ["setterId", "kind"],
    where: { ...poolSessions(orgId), ...(since ? { startedAt: { gte: since } } : {}), ...(setterIds ? { setterId: { in: setterIds } } : {}) },
    _sum: { durationSeconds: true },
    _count: { _all: true },
  });
}

const personSelect = { id: true, firstName: true, lastName: true, email: true, role: true, status: true, organizationId: true, callCenterPodId: true } as const;

/**
 * Usage on a center's pool, per person, for today / this week / this month (in
 * Central time) and all time. Narrow it to one person (`userId`: an agent's own
 * card) or to the people based in some pods (`podIds`: a floor manager's pods,
 * agents and floor managers whose home pod is one of them). Totals and groups
 * add up the rows returned. Groups: by pod for the whole center ("Senior
 * managers" for people with no pod), by role inside pods.
 */
export async function getCenterUsage(orgId: string, opts: { userId?: string; podIds?: string[]; now?: Date } = {}) {
  const starts = periodStarts(opts.now);
  const only = opts.userId ? [opts.userId] : undefined;
  const [members, pods, today, week, month, all] = await Promise.all([
    prisma.user.findMany({
      where: { organizationId: orgId, role: { in: ["CALL_CENTER_ADMIN", "CALL_CENTER_MANAGER", "SETTER"] }, ...(only ? { id: { in: only } } : {}) },
      orderBy: [{ role: "asc" }, { firstName: "asc" }],
      select: personSelect,
    }),
    prisma.pod.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "asc" }, select: { id: true, name: true } }),
    grouped(orgId, starts.today, only),
    grouped(orgId, starts.week, only),
    grouped(orgId, starts.month, only),
    grouped(orgId, null, only),
  ]);

  // Someone who used the pool and later left the center still counts.
  const known = new Set(members.map((m) => m.id));
  const leftIds = [...new Set(all.map((r) => r.setterId))].filter((id) => !known.has(id));
  const left = leftIds.length ? await prisma.user.findMany({ where: { id: { in: leftIds } }, select: personSelect }) : [];

  const podName = new Map(pods.map((p) => [p.id, p.name]));
  const raw = new Map<string, Record<(typeof PERIODS)[number], { seconds: number; calls: number; coaching: number }>>();
  const add = (period: (typeof PERIODS)[number], rows: typeof all) => {
    for (const r of rows) {
      let e = raw.get(r.setterId);
      if (!e) {
        e = { today: { seconds: 0, calls: 0, coaching: 0 }, week: { seconds: 0, calls: 0, coaching: 0 }, month: { seconds: 0, calls: 0, coaching: 0 }, all: { seconds: 0, calls: 0, coaching: 0 } };
        raw.set(r.setterId, e);
      }
      e[period].seconds += r._sum.durationSeconds ?? 0;
      if (r.kind === "COACH") e[period].coaching += r._count._all;
      else e[period].calls += r._count._all;
    }
  };
  add("today", today); add("week", week); add("month", month); add("all", all);

  let people: PersonUsage[] = [...members, ...left].map((u) => {
    const e = raw.get(u.id);
    const inCenter = u.organizationId === orgId;
    const podId = inCenter ? u.callCenterPodId : null;
    return {
      id: u.id,
      name: personName(u.firstName, u.lastName) || u.email,
      email: u.email,
      role: u.role,
      status: u.status,
      podId,
      podName: podId ? podName.get(podId) ?? "" : "",
      inCenter,
      today: bucket(e?.today.seconds, e?.today.calls, e?.today.coaching),
      week: bucket(e?.week.seconds, e?.week.calls, e?.week.coaching),
      month: bucket(e?.month.seconds, e?.month.calls, e?.month.coaching),
      all: bucket(e?.all.seconds, e?.all.calls, e?.all.coaching),
    };
  });
  if (opts.podIds) {
    const inPods = new Set(opts.podIds);
    people = people.filter((p) => p.podId != null && inPods.has(p.podId));
  }
  allocateTokens(people);

  const groupBy =(keyOf: (p: PersonUsage) => string, labelOf: (key: string) => string, order: string[]): UsageGroup[] => {
    const keys = [...new Set(people.map(keyOf))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return keys.map((key) => ({ key, label: labelOf(key), ...sumPeriods(people.filter((p) => keyOf(p) === key)) }));
  };
  const ROLE_LABEL: Record<string, string> = { SETTER: "Phone agents", CALL_CENTER_MANAGER: "Floor managers", CALL_CENTER_ADMIN: "Senior managers" };
  const byPod = groupBy(
    (p) => (!p.inCenter ? "left" : p.podId ?? "none"),
    (k) => (k === "left" ? "Left the center" : k === "none" ? "Senior managers" : podName.get(k) ?? "Pod"),
    [...pods.map((p) => p.id), "none", "left"],
  );
  const byRole = groupBy((p) => (p.inCenter ? p.role : "LEFT"), (k) => ROLE_LABEL[k] ?? "Left the center", ["SETTER", "CALL_CENTER_MANAGER", "CALL_CENTER_ADMIN", "LEFT"]);

  return { timeZone: CENTER_TIME_ZONE, starts, people, totals: sumPeriods(people), byPod, byRole };
}

export type CenterUsage = Awaited<ReturnType<typeof getCenterUsage>>;

const PERSON_ROLE: Record<string, string> = { SETTER: "Phone agent", CALL_CENTER_MANAGER: "Floor manager", CALL_CENTER_ADMIN: "Senior manager" };

/** Rows for the per-person table (components/callcenter/UsageByPerson). */
export function usageRows(people: PersonUsage[]) {
  return people.map((p) => ({
    id: p.id,
    name: p.name,
    email: p.email,
    roleLabel: p.inCenter ? PERSON_ROLE[p.role] ?? p.role : "Left the center",
    podName: p.podName,
    status: p.status,
    today: p.today,
    week: p.week,
    month: p.month,
    all: p.all,
  }));
}

/** today / week / month per person, for the Team table's usage columns. */
export function usageById(people: PersonUsage[]) {
  return Object.fromEntries(people.map((p) => [p.id, { today: p.today, week: p.week, month: p.month }]));
}
