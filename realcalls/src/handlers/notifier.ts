// Hourly: staff-level numbers to SetMo (POST <SETMO_NUMBERS_URL>, HMAC-signed).
// For each customer, the last 62 days of totals per day, office and staff member:
// how many real calls were graded and the sums of their scores, for the skills
// every call type shares. Never call words, call ids, outcomes, call types or
// times (days only).
//
// Each message covers a range of days and replaces what SetMo holds for those
// days. So a re-sent message changes nothing, a failed send is simply made again
// next hour, and a manager's "who took this call?" shows up on the next run.
import type { StaffDayTotal } from "../aws/store";
import { awsDeps } from "../aws/deps";
import { secretValue } from "../aws/config";
import { SHARED_SKILL_KEYS } from "../grade/rubrics";
import { errorName, log, signRequest } from "./shared";

/** Days sent each run: past the longest keep window (60), during which a manager
 *  can still reassign a call. */
export const WINDOW_DAYS = 62;
const MAX_ROWS = 2000;

export type NotifierDeps = {
  store: { customersWithSettings(): Promise<string[]>; staffTotals(customerId: string, fromDay: string, toDay: string): Promise<StaffDayTotal[]> };
  secret: () => Promise<string>;
  url: string;
  fetch: typeof fetch;
  now?: () => Date;
};

export type NumbersRow = { day: string; officeId: string | null; staffUserId: string | null; graded: number; overallSum: number; skillSums: Record<string, number> };
export type NumbersMessage = { customerId: string; from: string; to: string; rows: NumbersRow[] };

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => dayOf(new Date(Date.parse(day) + n * 86_400_000));
const round = (x: number) => Math.round(x * 1000) / 1000;

/** One customer's messages: whole days in order, at most `maxRows` rows each (a
 *  bigger single day goes alone). Together they cover every day from `from` to
 *  `to`, days with no rows included, so SetMo drops what no longer exists. */
export function numberMessages(customerId: string, totals: StaffDayTotal[], from: string, to: string, maxRows = MAX_ROWS): NumbersMessage[] {
  const byDay = new Map<string, NumbersRow[]>();
  for (const t of totals) {
    if (t.graded <= 0 || t.day < from || t.day > to) continue; // every call moved away, or out of range
    const row: NumbersRow = {
      day: t.day,
      officeId: t.officeId,
      staffUserId: t.staffUserId,
      graded: t.graded,
      overallSum: round(t.overallSum),
      skillSums: Object.fromEntries(Object.entries(t.skillSums).filter(([k]) => SHARED_SKILL_KEYS.includes(k)).map(([k, v]) => [k, round(v)])),
    };
    byDay.set(t.day, [...(byDay.get(t.day) ?? []), row]);
  }
  const messages: NumbersMessage[] = [];
  let start = from;
  let rows: NumbersRow[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const dayRows = byDay.get(day) ?? [];
    if (rows.length && rows.length + dayRows.length > maxRows) {
      messages.push({ customerId, from: start, to: addDays(day, -1), rows });
      start = day;
      rows = [];
    }
    rows.push(...dayRows);
  }
  messages.push({ customerId, from: start, to, rows });
  return messages;
}

export function makeNotifier(getDeps: () => NotifierDeps) {
  return async (): Promise<void> => {
    const d = getDeps();
    const path = new URL(d.url).pathname;
    const to = dayOf(d.now?.() ?? new Date());
    const from = addDays(to, -(WINDOW_DAYS - 1));
    for (const customerId of await d.store.customersWithSettings()) {
      try {
        const messages = numberMessages(customerId, await d.store.staffTotals(customerId, from, to), from, to);
        let sent = 0;
        for (const m of messages) {
          const body = JSON.stringify(m);
          const ts = String(Math.floor((d.now?.() ?? new Date()).getTime() / 1000));
          const res = await d.fetch(d.url, { method: "POST", headers: { "content-type": "application/json", "x-setmo-timestamp": ts, "x-setmo-signature": signRequest(await d.secret(), ts, "POST", path, body) }, body });
          if (!res.ok) {
            log("warn", "SetMo didn't take the numbers", { customerId, status: res.status });
            break; // next hour sends them all again
          }
          sent++;
        }
        log("info", "numbers sent", { customerId, messages: sent, of: messages.length, rows: messages.reduce((n, m) => n + m.rows.length, 0) });
      } catch (e) {
        log("error", "numbers failed", { customerId, error: errorName(e) });
      }
    }
  };
}

export const handler = makeNotifier(() => {
  const a = awsDeps();
  return { store: a.store, secret: () => secretValue(a.secrets, a.env.numbersSecretArn), url: a.env.setmoNumbersUrl, fetch };
});
