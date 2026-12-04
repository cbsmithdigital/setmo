// The real-call box's staff numbers, as SetMo reads and stores them. Pure: no
// database and no path aliases, so the box's tests import this file and check
// that what the box sends is what SetMo accepts.
//
// A message covers a range of days for one customer: per day, office and staff
// member, how many real calls were graded and the sums of their scores. It
// replaces what SetMo holds for those days. Changed rows are updated, new rows
// created, and rows the box no longer has (every call moved to someone else) removed.

export type NumbersRow = { day: string; officeId: string | null; staffUserId: string | null; graded: number; overallSum: number; skillSums: Record<string, number> };
export type NumbersMessage = { customerId: string; from: string; to: string; rows: NumbersRow[] };
export type StoredStat = NumbersRow & { id: string };

const MAX_ROWS = 5000;
const MAX_DAYS = 100;
const DAY_MS = 86_400_000;

const isDay = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const isId = (s: unknown): s is string | null => s === null || (typeof s === "string" && s.length > 0 && s.length <= 100);
const isObject = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);

/** The message, if well-formed; otherwise null. Scores must be possible: each sum
 *  between 0 and 5 per graded call. */
export function readNumbersMessage(raw: unknown): NumbersMessage | null {
  if (!isObject(raw)) return null;
  const { customerId, from, to, rows } = raw;
  if (typeof customerId !== "string" || !customerId || customerId.length > 100) return null;
  if (!isDay(from) || !isDay(to) || from > to || (Date.parse(to) - Date.parse(from)) / DAY_MS >= MAX_DAYS) return null;
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) return null;
  const out: NumbersRow[] = [];
  for (const r of rows) {
    if (!isObject(r)) return null;
    const { day, officeId, staffUserId, graded, overallSum, skillSums } = r;
    if (!isDay(day) || day < from || day > to || !isId(officeId) || !isId(staffUserId)) return null;
    if (typeof graded !== "number" || !Number.isInteger(graded) || graded < 1 || graded > 100_000) return null;
    const possible = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= graded * 5 + 1e-6;
    if (!possible(overallSum) || !isObject(skillSums)) return null;
    const sums: Record<string, number> = {};
    for (const [k, v] of Object.entries(skillSums)) {
      if (!/^[a-z0-9_]{1,40}$/.test(k) || !possible(v)) return null;
      sums[k] = v;
    }
    out.push({ day, officeId, staffUserId, graded, overallSum, skillSums: sums });
  }
  return { customerId, from, to, rows: out };
}

/** Only the account's offices and people, and only the skills every call type shares. */
export function scopeRows(rows: NumbersRow[], scope: { officeIds: Set<string>; people: Set<string>; skills: readonly string[] }): NumbersRow[] {
  return rows
    .filter((r) => (r.officeId == null || scope.officeIds.has(r.officeId)) && (r.staffUserId == null || scope.people.has(r.staffUserId)))
    .map((r) => ({ ...r, skillSums: Object.fromEntries(Object.entries(r.skillSums).filter(([k]) => scope.skills.includes(k))) }));
}

const keyOf = (r: { day: string; officeId: string | null; staffUserId: string | null }) => `${r.day}|${r.officeId ?? ""}|${r.staffUserId ?? ""}`;
const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;
function sameRow(a: NumbersRow, b: NumbersRow): boolean {
  const ka = Object.keys(a.skillSums);
  return a.graded === b.graded && close(a.overallSum, b.overallSum) && ka.length === Object.keys(b.skillSums).length && ka.every((k) => k in b.skillSums && close(a.skillSums[k], b.skillSums[k]));
}

/** What to write so the stored rows for a message's days match it. `stored` must
 *  be every stored row of that customer within the message's days. */
export function planStatChanges(stored: StoredStat[], incoming: NumbersRow[]): { create: NumbersRow[]; update: { id: string; row: NumbersRow }[]; remove: string[] } {
  const byKey = new Map(stored.map((s) => [keyOf(s), s])); // a stray duplicate: the last one is kept
  const create: NumbersRow[] = [];
  const update: { id: string; row: NumbersRow }[] = [];
  const seen = new Set<string>();
  const kept = new Set<string>();
  for (const r of incoming) {
    const k = keyOf(r);
    if (seen.has(k)) continue;
    seen.add(k);
    const s = byKey.get(k);
    if (!s) {
      create.push(r);
      continue;
    }
    kept.add(s.id);
    if (!sameRow(s, r)) update.push({ id: s.id, row: r });
  }
  return { create, update, remove: stored.filter((s) => !kept.has(s.id)).map((s) => s.id) };
}
