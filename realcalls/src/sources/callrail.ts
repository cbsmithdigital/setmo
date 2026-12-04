// CallRail (API v3, https://apidocs.callrail.com, checked 2026-12-04). The box
// pulls a practice's finished calls with a read-only API key the practice gives:
//  - Only from a CallRail account on a Healthcare plan (hipaa_account: true).
//    CallRail's terms forbid patient data otherwise.
//  - The recording is downloaded straight into the box's inbox and transcribed
//    by Amazon Transcribe. CallRail's own transcripts need a paid add-on through
//    the API, and are English-only on HIPAA accounts.
//  - No webhooks: CallRail never re-sends one and switches a failing one off, so
//    the box checks each account on a schedule (handlers/callrail.ts).
//  - Recording links are temporary on HIPAA accounts. They're never stored or logged.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { CallerDetails } from "../mask/types";
import type { CustomerSettings, Direction } from "../pipeline/types";
import { lineKey } from "../pipeline/rules";

const BASE = "https://api.callrail.com/v3";
/** CallRail asks integrations to name themselves in this header. */
const REQUEST_FROM = "setmo_real_calls";
/** Fields asked for on each call: only ones CallRail lists as selectable. The rest
 *  (answered, voicemail, direction, duration, start_time, recording, the phone
 *  numbers, customer_name) come by default. */
export const CALL_FIELDS = ["company_id", "tracker_id", "agent_email", "first_call", "call_type"] as const;

/** CallRail reads times in the account's own time zone unless told: always UTC
 *  here, to the minute, in the form its docs show ("2015-09-05T14:00"). */
export const callRailTime = (iso: string) => new Date(iso).toISOString().slice(0, 16);

const id = z.union([z.string(), z.number()]).transform(String);
const Account = z.object({ id, numeric_id: id.nullish(), name: z.string().nullish(), hipaa_account: z.boolean().nullish() }).passthrough();
const Company = z.object({ id, name: z.string().nullish(), status: z.string().nullish() }).passthrough();
const Call = z
  .object({
    id,
    answered: z.boolean().nullish(),
    voicemail: z.boolean().nullish(),
    direction: z.string().nullish(),
    duration: z.number().nullish(),
    start_time: z.string().nullish(),
    recording: z.string().nullish(),
    company_id: id.nullish(),
    tracker_id: id.nullish(),
    agent_email: z.string().nullish(),
    business_phone_number: z.string().nullish(),
    first_call: z.boolean().nullish(),
    customer_name: z.string().nullish(),
    customer_phone_number: z.string().nullish(),
    tracking_phone_number: z.string().nullish(),
    call_type: z.string().nullish(),
  })
  .passthrough();
export type CallRailCall = z.infer<typeof Call>;

export class CallRailError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "CallRailError";
  }
}

export type CallRailAccount = { pathId: string; name: string | null; hipaa: boolean };

export type CallRailClient = {
  /** The account this key can see with that id (CallRail's 9-digit number or its ACC… id), or null. */
  findAccount(accountId: string): Promise<CallRailAccount | null>;
  companies(pathId: string): Promise<{ id: string; name: string }[]>;
  /** Calls that started between `start` and `end` (ISO times), at most `max`. */
  calls(pathId: string, range: { start: string; end: string }, max: number): Promise<CallRailCall[]>;
  /** A short-lived link to the call's MP3, or null when the call has none. */
  recordingUrl(pathId: string, callId: string): Promise<string | null>;
  download(url: string, maxBytes: number): Promise<Uint8Array>;
};

/** Recordings come from CallRail or, on HIPAA accounts, a temporary S3 link. */
const downloadHostOk = (host: string) => host.endsWith(".callrail.com") || host.endsWith(".amazonaws.com");

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw new CallRailError(413, "The recording is too large");
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new CallRailError(413, "The recording is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function makeCallRailClient(apiKey: string, fetchImpl: typeof fetch = fetch): CallRailClient {
  const headers = { authorization: `Token token="${apiKey}"`, "request-from": REQUEST_FROM, accept: "application/json" };
  async function getJson(url: string): Promise<unknown> {
    const u = new URL(url);
    // The key only ever goes to CallRail's API.
    if (u.protocol !== "https:" || u.host !== "api.callrail.com") throw new CallRailError(0, "Not CallRail's API");
    const res = await fetchImpl(u, { headers, redirect: "error", signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new CallRailError(res.status, `CallRail answered ${res.status}`);
    return res.json();
  }
  const enc = encodeURIComponent;

  return {
    async findAccount(accountId) {
      const r = z.object({ accounts: z.array(Account) }).parse(await getJson(`${BASE}/a.json?per_page=250&fields=numeric_id`));
      const a = r.accounts.find((x) => x.id === accountId || x.numeric_id === accountId);
      return a ? { pathId: a.numeric_id ?? a.id, name: a.name ?? null, hipaa: a.hipaa_account === true } : null;
    },
    async companies(pathId) {
      const out: { id: string; name: string }[] = [];
      for (let page = 1; page <= 20; page++) {
        const r = z.object({ companies: z.array(Company), total_pages: z.number().nullish() }).parse(await getJson(`${BASE}/a/${enc(pathId)}/companies.json?per_page=250&page=${page}`));
        out.push(...r.companies.filter((c) => c.status !== "disabled").map((c) => ({ id: c.id, name: c.name ?? c.id })));
        if (!r.total_pages || page >= r.total_pages) break;
      }
      return out;
    },
    async calls(pathId, range, max) {
      const q = new URLSearchParams({ start_date: callRailTime(range.start), end_date: callRailTime(range.end), time_zone: "Etc/UTC", fields: CALL_FIELDS.join(","), per_page: "250", relative_pagination: "true" });
      let url: string | null = `${BASE}/a/${enc(pathId)}/calls.json?${q}`;
      const out: CallRailCall[] = [];
      while (url && out.length < max) {
        const r = z.object({ calls: z.array(Call), has_next_page: z.boolean().nullish(), next_page: z.string().nullish() }).parse(await getJson(url));
        out.push(...r.calls);
        url = r.has_next_page && r.next_page ? r.next_page : null; // getJson refuses any host but the API
      }
      return out.slice(0, max);
    },
    async recordingUrl(pathId, callId) {
      try {
        const r = z.object({ url: z.string().nullish() }).parse(await getJson(`${BASE}/a/${enc(pathId)}/calls/${enc(callId)}/recording.json`));
        return r.url ?? null;
      } catch (e) {
        if (e instanceof CallRailError && e.status === 404) return null;
        throw e;
      }
    },
    async download(url, maxBytes) {
      // Redirects are followed by hand so every hop is checked, and the API key
      // is never sent: the link carries its own access.
      let u = new URL(url);
      for (let hop = 0; hop < 5; hop++) {
        if (u.protocol === "http:" && u.host === "app.callrail.com") u.protocol = "https:";
        if (u.protocol !== "https:" || !downloadHostOk(u.host)) throw new CallRailError(0, "Unexpected recording host");
        const res = await fetchImpl(u, { redirect: "manual", signal: AbortSignal.timeout(120_000) });
        if (res.status >= 300 && res.status < 400) {
          const next = res.headers.get("location");
          if (!next) throw new CallRailError(res.status, "A redirect with nowhere to go");
          u = new URL(next, u);
          continue;
        }
        if (!res.ok) throw new CallRailError(res.status, `The recording answered ${res.status}`);
        return readCapped(res, maxBytes);
      }
      throw new CallRailError(0, "Too many redirects");
    },
  };
}

/** How a staff member's email is known to the box: hashed, so the roster never
 *  holds staff emails. SetMo makes the same id (setmo/src/lib/realcalls-crypto.ts). */
export const emailId = (email: string) => `email:${createHash("sha256").update(email.trim().toLowerCase(), "utf8").digest("hex")}`;

/** A CallRail call as the box's intake sees it. */
export function callInput(c: CallRailCall): {
  externalId: string;
  callrailCompanyId: string | null;
  direction: Direction;
  startedAt: string | null;
  durationSeconds: number;
  practiceLine: string | null;
  answeredLine: string | null;
  phoneSystemUserId: string | null;
  firstCall: boolean | null;
  caller: CallerDetails;
} {
  return {
    externalId: c.id,
    callrailCompanyId: c.company_id ?? null,
    direction: c.direction === "inbound" || c.direction === "outbound" ? c.direction : "unknown",
    startedAt: c.start_time ?? null,
    durationSeconds: Math.max(0, Math.round(c.duration ?? 0)),
    practiceLine: c.tracking_phone_number ?? null, // the number the caller dialed
    answeredLine: c.business_phone_number ?? null, // the phone that picked up
    phoneSystemUserId: c.agent_email ? emailId(c.agent_email) : null, // only for calls answered inside CallRail
    firstCall: c.first_call ?? null,
    caller: { ...(c.customer_name ? { name: c.customer_name } : {}), ...(c.customer_phone_number ? { phone: c.customer_phone_number } : {}) },
  };
}

export type SkipReason = "not_answered" | "no_recording" | "too_short" | "not_a_tracked_line" | "returning_caller";

/** Why a call isn't worth downloading (the pipeline checks the filters again). */
export function skipReason(c: CallRailCall, settings: Pick<CustomerSettings, "filters">): SkipReason | null {
  if (!c.answered || c.voicemail) return "not_answered";
  if (!c.recording) return "no_recording";
  if ((c.duration ?? 0) < settings.filters.minSeconds) return "too_short";
  const tracked = settings.filters.lines.map(lineKey).filter(Boolean);
  if (tracked.length && !tracked.includes(lineKey(c.tracking_phone_number))) return "not_a_tracked_line";
  if (settings.filters.newCallersOnly && c.first_call === false) return "returning_caller";
  return null;
}
