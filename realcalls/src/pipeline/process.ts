// One call through the box: BAA gate → filters → masking → quick check → staff
// match → grade → final scrub → store. Errors (detector, model, a half-graded
// result) propagate, so the queue retries the call; nothing unmasked is stored
// and nothing is graded unmasked.

import { maskCall } from "../mask/engine";
import type { PiiDetector, Turn } from "../mask/types";
import { finalizeGrade, gradeCall, triageCall } from "../grade/grader";
import { assignRoles, splitSpeakers } from "../grade/speakers";
import type { ModelClient, Usage } from "../grade/model";
import { checkFilters, matchStaff, monthOf } from "./rules";
import type { CallMeta, CallRecord, CallStore, CustomerSettings, StaffMember } from "./types";

export type Deps = { model: ModelClient; detector: PiiDetector; store: CallStore; now?: () => Date };

const DAY = 86_400_000;

export async function processCall(
  input: { meta: CallMeta; turns: Turn[]; settings: CustomerSettings; roster: StaffMember[] },
  deps: Deps,
): Promise<CallRecord> {
  const { meta, turns, settings, roster } = input;
  const now = deps.now?.() ?? new Date();
  const month = monthOf(now);
  const base: CallRecord = {
    callId: meta.callId,
    customerId: meta.customerId,
    officeId: meta.officeId,
    source: meta.source,
    externalId: meta.externalId,
    receivedAt: meta.receivedAt,
    startedAt: meta.startedAt,
    durationSeconds: meta.durationSeconds,
    direction: meta.direction,
    status: "rejected",
    staff: { userId: null, firstName: null, how: "none" },
    usage: [],
  };

  // The BAA gate: no agreement on file (or turned off), nothing is processed.
  if (!settings.baaSignedAt || !settings.enabled) {
    const rec: CallRecord = { ...base, status: "rejected", reason: settings.baaSignedAt ? "turned_off" : "no_baa" };
    await deps.store.save(rec);
    return rec;
  }

  const filter = checkFilters(meta, settings, await deps.store.gradedThisMonth(meta.customerId, month));
  if (!filter.ok) {
    const rec: CallRecord = { ...base, status: "filtered", reason: filter.reason };
    await deps.store.save(rec);
    return rec;
  }

  const office = settings.offices.find((o) => o.id === meta.officeId) ?? null;
  const practiceNames = [...settings.practiceNames, ...settings.offices.map((o) => o.name)];
  let masked = await maskCall(turns, {
    caller: meta.caller,
    keep: {
      staff: roster.map((s) => `${s.firstName} ${s.lastName}`.trim()),
      practice: practiceNames,
      doctors: settings.doctorNames,
    },
    detector: deps.detector,
    language: meta.language ?? "en",
  });

  // Speakers: a transcription service's labels become staff / caller; a
  // transcript with no speakers is split by Claude Haiku, on the masked text.
  const usage: Usage[] = [];
  masked = { ...masked, turns: assignRoles(masked.turns, { direction: meta.direction, practiceNames }) };
  const split = await splitSpeakers(deps.model, masked, { practiceName: office?.name ?? settings.practiceNames[0] ?? null, direction: meta.direction });
  masked = split.result;
  if (split.usage) usage.push(split.usage);
  const { triage, usage: tu } = await triageCall(deps.model, {
    turns: masked.turns,
    services: settings.services,
    practiceName: office?.name ?? settings.practiceNames[0] ?? null,
    direction: meta.direction,
    durationSeconds: meta.durationSeconds,
  });
  usage.push(tu);
  const staff = matchStaff(meta, triage.staff_first_name, roster);
  const direction = triage.direction !== "unknown" ? triage.direction : meta.direction;
  const triageRec = { isOpportunity: triage.is_opportunity, callReason: triage.call_reason, callType: triage.call_type, confidence: triage.confidence };

  // Not an opportunity: counted, never graded, and the transcript isn't kept.
  if (!triage.is_opportunity) {
    const rec: CallRecord = { ...base, direction, status: "skipped", reason: "not_an_opportunity", staff, triage: triageRec, maskCounts: masked.counts, usage };
    await deps.store.save(rec);
    return rec;
  }

  const graded = await gradeCall(deps.model, {
    turns: masked.turns,
    service: triage.call_type,
    direction,
    durationSeconds: meta.durationSeconds,
    practiceName: office?.name ?? settings.practiceNames[0] ?? null,
    offerFraming: office?.offerFraming ?? null,
    staffFirstName: staff.firstName ?? (triage.staff_first_name || null),
  });
  usage.push(graded.usage);
  const final = finalizeGrade(graded.grade, masked, graded.leftovers);

  const expiresAt = new Date(now.getTime() + Math.min(60, Math.max(7, settings.keepDays || 30)) * DAY);
  const rec: CallRecord = {
    ...base,
    direction,
    status: "graded",
    staff,
    triage: triageRec,
    grade: final.grade,
    maskCounts: final.mask.counts,
    missesMasked: final.missesMasked,
    usage,
    expiresAt: expiresAt.toISOString(),
  };
  await deps.store.save(rec, { transcript: final.mask.turns, key: final.mask.key, expiresAt });
  await deps.store.addGraded(meta.customerId, month);
  return rec;
}
