// Pipeline tests: in-memory store, stand-in model and detector, made-up calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { z } from "zod";
import { processCall } from "./process";
import { checkFilters, matchStaff } from "./rules";
import type { CallMeta, CallRecord, CallStore, CustomerSettings, StaffMember } from "./types";
import type { MaskKey, PiiDetector, Turn } from "../mask/types";
import type { ModelClient, StructuredRequest } from "../grade/model";
import { rubricFor } from "../grade/rubrics";
import { unmaskTurns } from "../mask/unmask";

class MemoryStore implements CallStore {
  records: CallRecord[] = [];
  private: { callId: string; transcript: Turn[]; key: MaskKey; expiresAt: Date }[] = [];
  counts = new Map<string, number>();
  async gradedThisMonth(c: string, m: string) { return this.counts.get(`${c}|${m}`) ?? 0; }
  async save(r: CallRecord, p?: { transcript: Turn[]; key: MaskKey; expiresAt: Date }) {
    this.records.push(r);
    if (p) this.private.push({ callId: r.callId, ...p });
  }
  async addGraded(c: string, m: string) { this.counts.set(`${c}|${m}`, (this.counts.get(`${c}|${m}`) ?? 0) + 1); }
}

const noDetector: PiiDetector = { async detect() { return []; } };
const detectorFlagging = (words: string[]): PiiDetector => ({
  async detect(text) {
    return words.flatMap((w) => {
      const i = text.indexOf(w);
      return i >= 0 ? [{ type: "NAME", start: i, end: i + w.length, score: 0.95 }] : [];
    });
  },
});

function model(opts: { opportunity?: boolean; callType?: string; staff?: string; leftovers?: { text: string; kind: string }[] } = {}) {
  const calls: StructuredRequest<z.ZodType>[] = [];
  const client: ModelClient = {
    async structured(req) {
      calls.push(req as StructuredRequest<z.ZodType>);
      const triage = req.maxTokens <= 400;
      const reply = triage
        ? { is_opportunity: opts.opportunity ?? true, call_reason: "new_patient", call_type: opts.callType ?? "IMPLANT", direction: "unknown", staff_first_name: opts.staff ?? "Sam", confidence: "high" }
        : {
            overall: 3.8,
            skills: rubricFor(opts.callType ?? "IMPLANT").skills.map((s) => ({ key: s.key, score: 3.8, reasoning: "Solid with [CALLER]." })),
            wins: ["Greeted warmly"], misses: ["Didn't ask about timing"], replacement_phrases: [], coaching: "Ask what prompted the call.",
            next_scenario: "A price-shocked implant caller", narrative: "Friendly call, consult booked.", booked: true, disposition: "booked",
            lead_states: [], primary_blocker: "none", booked_commitment: "firm", deposit_discussed: false, appointment_framed_correctly: true,
            risk_flags: [], recoverable: true, next_action: "", transcript_quality: "good", personal_details_seen: opts.leftovers ?? [],
          };
      return { data: req.schema.parse(reply), usage: { model: req.model, inputTokens: triage ? 900 : 3000, outputTokens: triage ? 60 : 900 } };
    },
  };
  return { client, calls };
}

const SETTINGS: CustomerSettings = {
  customerId: "cust-1",
  baaSignedAt: "2026-12-01T00:00:00Z",
  enabled: true,
  services: ["IMPLANT", "DENTURE", "GENERAL"],
  keepDays: 30,
  namesOnScreen: true,
  monthlyCap: 100,
  filters: { lines: [], newCallersOnly: false, minSeconds: 60 },
  offices: [{ id: "off-1", name: "Bright Smiles Dental", offerFraming: "Free implant consult" }],
  practiceNames: ["Bright Smiles Dental"],
  doctorNames: ["Dr. Anita Patel"],
};
const ROSTER: StaffMember[] = [
  { userId: "u-sam", officeId: "off-1", firstName: "Sam", lastName: "Ortiz", phoneSystemIds: ["ghl-77"], lines: [] },
  { userId: "u-kim", officeId: "off-1", firstName: "Kim", lastName: "Lee", phoneSystemIds: [], lines: ["+1 (480) 555-0300"] },
];
const META: CallMeta = {
  callId: "call-1", customerId: "cust-1", officeId: "off-1", source: "api", externalId: "ext-1", receivedAt: "2026-12-04T15:00:00Z",
  startedAt: "2026-12-04T14:55:00Z", durationSeconds: 240, direction: "inbound", caller: { name: "Maria Gonzalez", phone: "480-555-0142" },
};
const TURNS: Turn[] = [
  { speaker: "staff", text: "Bright Smiles Dental, this is Sam." },
  { speaker: "caller", text: "Hi, I'm Maria Gonzalez, my sister Lucia had implants with Dr. Patel." },
  { speaker: "staff", text: "Wonderful. Can I get a good number, Maria?" },
  { speaker: "caller", text: "480-555-0142." },
];
const NOW = () => new Date("2026-12-04T15:01:00Z");

test("no BAA on file: nothing is masked, sent to a model or kept", async () => {
  const store = new MemoryStore();
  const m = model();
  const rec = await processCall({ meta: META, turns: TURNS, settings: { ...SETTINGS, baaSignedAt: null }, roster: ROSTER }, { model: m.client, detector: noDetector, store, now: NOW });
  assert.equal(rec.status, "rejected");
  assert.equal(rec.reason, "no_baa");
  assert.equal(m.calls.length, 0);
  assert.equal(store.private.length, 0);
});

test("filters run before any spending: too short, untracked line, returning caller, monthly cap", async () => {
  const run = async (meta: Partial<CallMeta>, settings: Partial<CustomerSettings>, graded = 0) => {
    const store = new MemoryStore();
    if (graded) store.counts.set("cust-1|2026-12", graded);
    const m = model();
    const rec = await processCall({ meta: { ...META, ...meta }, turns: TURNS, settings: { ...SETTINGS, ...settings }, roster: ROSTER }, { model: m.client, detector: noDetector, store, now: NOW });
    assert.equal(m.calls.length, 0);
    return rec.reason;
  };
  assert.equal(await run({ durationSeconds: 30 }, {}), "too_short");
  assert.equal(await run({ practiceLine: "480-555-9999" }, { filters: { lines: ["(480) 555-0100"], newCallersOnly: false, minSeconds: 60 } }), "not_a_tracked_line");
  assert.equal(await run({ firstCall: false }, { filters: { lines: [], newCallersOnly: true, minSeconds: 60 } }), "returning_caller");
  assert.equal(await run({}, { monthlyCap: 5 }, 5), "monthly_cap");
  assert.deepEqual(checkFilters({ ...META, practiceLine: "+1 480 555 0100" }, { ...SETTINGS, filters: { lines: ["(480) 555-0100"], newCallersOnly: false, minSeconds: 60 } }, 0), { ok: true });
});

test("not an opportunity: counted, never graded, and no transcript kept", async () => {
  const store = new MemoryStore();
  const m = model({ opportunity: false });
  const rec = await processCall({ meta: META, turns: TURNS, settings: SETTINGS, roster: ROSTER }, { model: m.client, detector: noDetector, store, now: NOW });
  assert.equal(rec.status, "skipped");
  assert.equal(m.calls.length, 1); // the quick check only
  assert.equal(store.private.length, 0);
  assert.equal(await store.gradedThisMonth("cust-1", "2026-12"), 0);
});

test("a graded call: masked before any model, matched to staff, kept for the window, key apart, counted", async () => {
  const store = new MemoryStore();
  const m = model({ callType: "IMPLANT", staff: "Sam", leftovers: [{ text: "Lucia", kind: "PERSON" }] });
  const rec = await processCall({ meta: META, turns: TURNS, settings: SETTINGS, roster: ROSTER }, { model: m.client, detector: noDetector, store, now: NOW });

  assert.equal(rec.status, "graded");
  assert.deepEqual(rec.staff, { userId: "u-sam", firstName: "Sam", how: "greeting" });
  assert.equal(rec.direction, "inbound");
  assert.equal(rec.grade?.rubricId, "implant.v1");
  assert.equal(rec.usage.length, 2);
  assert.equal(rec.missesMasked, 1);
  assert.equal(rec.expiresAt, "2027-01-03T15:01:00.000Z");
  // nothing real reached either model
  for (const req of m.calls) for (const real of ["Maria", "Gonzalez", "0142"]) assert.ok(!req.user.includes(real), `${real} reached the model`);
  // the kept transcript is masked (incl. the grader's find), the key restores it exactly
  const kept = store.private[0];
  const keptText = kept.transcript.map((t) => t.text).join(" ");
  for (const real of ["Maria", "Gonzalez", "0142", "Lucia"]) assert.ok(!keptText.includes(real), `${real} kept unmasked`);
  assert.ok(keptText.includes("Dr. Patel") && keptText.includes("this is Sam"));
  assert.deepEqual(unmaskTurns(kept.transcript, kept.key).map((t) => t.text), TURNS.map((t) => t.text));
  // the stored record itself carries no call words
  assert.ok(!JSON.stringify(rec).includes("Maria"));
  assert.equal(await store.gradedThisMonth("cust-1", "2026-12"), 1);
});

test("the detector's finds are masked too; if it fails, the call isn't processed", async () => {
  const store = new MemoryStore();
  const m = model();
  await processCall({ meta: META, turns: TURNS, settings: SETTINGS, roster: ROSTER }, { model: m.client, detector: detectorFlagging(["Lucia"]), store, now: NOW });
  assert.ok(!m.calls[0].user.includes("Lucia"));
  const broken: PiiDetector = { async detect() { throw new Error("throttled"); } };
  const store2 = new MemoryStore();
  await assert.rejects(processCall({ meta: META, turns: TURNS, settings: SETTINGS, roster: ROSTER }, { model: model().client, detector: broken, store: store2, now: NOW }), /throttled/);
  assert.equal(store2.records.length, 0);
});

test("staff matching: phone-system id, then a personal line, then a unique greeting name", () => {
  assert.equal(matchStaff({ ...META, phoneSystemUserId: "ghl-77" }, "", ROSTER).how, "phone_user");
  assert.deepEqual(matchStaff({ ...META, practiceLine: "480.555.0300" }, "", ROSTER), { userId: "u-kim", firstName: "Kim", how: "line" });
  assert.equal(matchStaff(META, "sam", ROSTER).userId, "u-sam");
  const twoSams = [...ROSTER, { userId: "u-sam2", officeId: "off-1", firstName: "Sam", lastName: "Reed", phoneSystemIds: [], lines: [] }];
  assert.deepEqual(matchStaff(META, "Sam", twoSams), { userId: null, firstName: null, how: "none" });
  assert.equal(matchStaff(META, "", ROSTER).how, "none");
});
