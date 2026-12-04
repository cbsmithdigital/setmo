// Hourly: pulls each connected CallRail account's finished calls into the box.
//
// For each customer with a CallRail key (sealed; see sources/callrail.ts):
//  1. Nothing without the BAA on file and real calls on, and nothing from a
//     CallRail account that isn't on a Healthcare plan.
//  2. List the calls that started since the last check. A call is only taken 25
//     minutes after it started, so its recording is attached, and the window
//     overlaps the last one by 3 hours so a late recording isn't missed.
//  3. Skip what wouldn't be graded anyway (missed, voicemail, too short, no
//     recording, an untracked line, a returning caller when only new ones count,
//     an office that isn't mapped), so it's never downloaded.
//  4. Claim the call id (each call is taken once), download the recording into
//     the inbox, and leave its details beside it. Amazon Transcribe takes it from
//     there, as with an upload. If anything fails, the claim is released and the
//     next check starts from that call.
// Logs carry ids, counts and error classes only: never numbers, names or links.
import { randomUUID } from "node:crypto";
import type { CallMeta, CustomerSettings } from "../pipeline/types";
import { monthOf } from "../pipeline/rules";
import { pendingKey, type Inbox } from "../aws/inbox";
import { recordingKey } from "../aws/transcribe";
import { awsDeps } from "../aws/deps";
import { CallRailError, callInput, makeCallRailClient, skipReason, type CallRailClient } from "../sources/callrail";
import { resolveOffice } from "./intake";
import { errorName, log } from "./shared";

const SOURCE = "callrail";
const SETTLE_MS = 25 * 60_000; // CallRail attaches the recording within 20 minutes of hangup
const OVERLAP_MS = 3 * 3_600_000;
const FIRST_LOOK_MS = 3 * 3_600_000; // a new connection starts with the last few hours, not the account's history
const MAX_LISTED = 2000;
const MAX_FETCHED = 150; // per customer per run; the rest wait for the next run
const MAX_BYTES = 150 * 1024 * 1024;

export type CallRailDeps = {
  store: {
    customersWithSource(source: string): Promise<string[]>;
    getSettings(customerId: string): Promise<CustomerSettings | null>;
    getSourceCredential(customerId: string, source: string): Promise<{ accountId: string; apiKey: string } | null>;
    getCursor(customerId: string, source: string): Promise<string | null>;
    setCursor(customerId: string, source: string, at: string): Promise<void>;
    setSourceStatus(customerId: string, source: string, status: { at: string; status: string; counts: Record<string, number> }): Promise<void>;
    gradedThisMonth(customerId: string, month: string): Promise<number>;
    claimExternalId(customerId: string, source: string, externalId: string, callId: string): Promise<{ status: "new" } | { status: "seen"; callId: string }>;
    releaseExternalId(customerId: string, source: string, externalId: string): Promise<void>;
  };
  inbox: Pick<Inbox, "putJson" | "putBytes">;
  client: (apiKey: string) => CallRailClient;
  now?: () => Date;
};

type Counts = { listed: number; queued: number; alreadyIn: number; skipped: number; noOffice: number; failed: number };

const earlier = (a: string | null, b: string | null) => (a && b ? (Date.parse(a) <= Date.parse(b) ? a : b) : (a ?? b));

async function checkCustomer(d: CallRailDeps, customerId: string, now: Date): Promise<{ status: string; counts: Counts }> {
  const counts: Counts = { listed: 0, queued: 0, alreadyIn: 0, skipped: 0, noOffice: 0, failed: 0 };
  const settings = await d.store.getSettings(customerId);
  if (!settings?.baaSignedAt || !settings.enabled) return { status: "off", counts }; // nothing is pulled without the BAA
  const cred = await d.store.getSourceCredential(customerId, SOURCE);
  if (!cred) return { status: "not_connected", counts };
  const cr = d.client(cred.apiKey);

  let account;
  try {
    account = await cr.findAccount(cred.accountId);
  } catch (e) {
    if (e instanceof CallRailError && (e.status === 401 || e.status === 403)) return { status: "key_refused", counts };
    throw e;
  }
  if (!account) return { status: "account_not_found", counts };
  if (!account.hipaa) return { status: "not_hipaa", counts }; // CallRail's terms: no patient data off a Healthcare plan

  const end = new Date(now.getTime() - SETTLE_MS);
  const cursor = await d.store.getCursor(customerId, SOURCE);
  const start = new Date(cursor ? Date.parse(cursor) - OVERLAP_MS : end.getTime() - FIRST_LOOK_MS);
  if (start >= end) return { status: "ok", counts };

  if (settings.monthlyCap != null && (await d.store.gradedThisMonth(customerId, monthOf(now))) >= settings.monthlyCap) {
    await d.store.setCursor(customerId, SOURCE, end.toISOString()); // calls past the cap aren't graded later either
    return { status: "monthly_cap", counts };
  }

  const calls = (await cr.calls(account.pathId, { start: start.toISOString(), end: end.toISOString() }, MAX_LISTED))
    .filter((c) => c.start_time && !Number.isNaN(Date.parse(c.start_time)) && Date.parse(c.start_time) <= end.getTime())
    .sort((a, b) => Date.parse(a.start_time!) - Date.parse(b.start_time!));
  counts.listed = calls.length;

  let resumeAt: string | null = null; // the first call that failed or wasn't reached
  for (const c of calls) {
    if (counts.queued >= MAX_FETCHED) {
      resumeAt = earlier(resumeAt, c.start_time!);
      break;
    }
    if (skipReason(c, settings)) {
      counts.skipped++;
      continue;
    }
    const input = callInput(c);
    const office = resolveOffice(settings, { callrailCompanyId: input.callrailCompanyId, practiceLine: input.practiceLine });
    if (office === "unknown" || office === "ambiguous") {
      counts.noOffice++;
      continue;
    }
    const callId = randomUUID();
    const claim = await d.store.claimExternalId(customerId, SOURCE, input.externalId, callId);
    if (claim.status === "seen") {
      counts.alreadyIn++;
      continue;
    }
    try {
      const url = await cr.recordingUrl(account.pathId, input.externalId);
      if (!url) throw new CallRailError(404, "No recording yet");
      const audio = await cr.download(url, MAX_BYTES);
      const meta: CallMeta = {
        callId,
        customerId,
        officeId: office.id,
        source: SOURCE,
        externalId: input.externalId,
        receivedAt: now.toISOString(),
        startedAt: input.startedAt,
        durationSeconds: input.durationSeconds,
        direction: input.direction,
        practiceLine: input.practiceLine,
        answeredLine: input.answeredLine,
        phoneSystemUserId: input.phoneSystemUserId,
        firstCall: input.firstCall,
        caller: input.caller,
      };
      const recKey = recordingKey(customerId, callId, "mp3");
      // Details first: the recording's arrival is what starts transcription.
      await d.inbox.putJson(pendingKey(customerId, callId), { meta, recordingKey: recKey });
      await d.inbox.putBytes(recKey, audio, "audio/mpeg");
      counts.queued++;
    } catch (e) {
      counts.failed++;
      resumeAt = earlier(resumeAt, c.start_time!);
      await d.store.releaseExternalId(customerId, SOURCE, input.externalId).catch(() => undefined);
      log("warn", "callrail call not fetched", { customerId, callId, error: errorName(e), status: e instanceof CallRailError ? e.status : null });
    }
  }
  await d.store.setCursor(customerId, SOURCE, resumeAt ?? end.toISOString());
  return { status: counts.failed ? "partial" : "ok", counts };
}

export function makeCallRailPoller(getDeps: () => CallRailDeps) {
  return async (): Promise<void> => {
    const d = getDeps();
    for (const customerId of await d.store.customersWithSource(SOURCE)) {
      const now = d.now?.() ?? new Date();
      try {
        const r = await checkCustomer(d, customerId, now);
        await d.store.setSourceStatus(customerId, SOURCE, { at: now.toISOString(), status: r.status, counts: r.counts });
        log(r.status === "ok" || r.status === "off" ? "info" : "warn", "callrail checked", { customerId, status: r.status, ...r.counts });
      } catch (e) {
        log("error", "callrail check failed", { customerId, error: errorName(e), status: e instanceof CallRailError ? e.status : null });
        await d.store.setSourceStatus(customerId, SOURCE, { at: now.toISOString(), status: "error", counts: {} }).catch(() => undefined);
      }
    }
  };
}

export const handler = makeCallRailPoller(() => {
  const a = awsDeps();
  return { store: a.store, inbox: a.inbox, client: (apiKey: string) => makeCallRailClient(apiKey) };
});
