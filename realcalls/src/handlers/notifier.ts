// Hourly: staff-level numbers to SetMo (POST <SETMO_NUMBERS_URL>, HMAC-signed).
// Per customer, per office and staff member with newly graded calls: how many,
// and their average overall and skill scores. Never call words, outcomes, call
// types or times. Sent items are cleared only after SetMo accepts them.
import type { OutboxItem } from "../aws/store";
import { awsDeps } from "../aws/deps";
import { secretValue } from "../aws/config";
import { errorName, log, signRequest } from "./shared";

export type NotifierDeps = {
  store: { customersWithSettings(): Promise<string[]>; outbox(customerId: string): Promise<OutboxItem[]>; clearOutbox(items: OutboxItem[]): Promise<void> };
  secret: () => Promise<string>;
  url: string;
  fetch: typeof fetch;
  now?: () => Date;
};

const avg = (xs: number[]) => Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10;

/** Staff-level numbers from outbox items. */
export function summarize(items: OutboxItem[]) {
  const groups = new Map<string, OutboxItem[]>();
  for (const i of items) {
    const k = `${i.officeId ?? ""}|${i.staffUserId ?? ""}`;
    groups.set(k, [...(groups.get(k) ?? []), i]);
  }
  return [...groups.values()].map((g) => {
    const keys = [...new Set(g.flatMap((i) => Object.keys(i.skills)))];
    return {
      officeId: g[0].officeId,
      staffUserId: g[0].staffUserId, // null: on the "Who took this call?" list
      graded: g.length,
      overall: avg(g.map((i) => i.overall)),
      skills: Object.fromEntries(keys.map((k) => [k, avg(g.map((i) => i.skills[k]).filter((v): v is number => typeof v === "number"))])),
    };
  });
}

export function makeNotifier(getDeps: () => NotifierDeps) {
  return async (): Promise<void> => {
    const d = getDeps();
    const path = new URL(d.url).pathname;
    for (const customerId of await d.store.customersWithSettings()) {
      const items = await d.store.outbox(customerId);
      if (!items.length) continue;
      const body = JSON.stringify({ customerId, staff: summarize(items) });
      const ts = String(Math.floor((d.now?.() ?? new Date()).getTime() / 1000));
      try {
        const res = await d.fetch(d.url, { method: "POST", headers: { "content-type": "application/json", "x-setmo-timestamp": ts, "x-setmo-signature": signRequest(await d.secret(), ts, "POST", path, body) }, body });
        if (!res.ok) {
          log("warn", "SetMo didn't take the numbers", { customerId, status: res.status });
          continue; // kept for the next run
        }
        await d.store.clearOutbox(items);
        log("info", "numbers sent", { customerId, calls: items.length });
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
