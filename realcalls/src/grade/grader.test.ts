// Grader tests with a stand-in model (no network, made-up calls only).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { z } from "zod";
import { maskCall } from "../mask/index";
import type { Turn } from "../mask/types";
import { triageCall, gradeCall, finalizeGrade, IncompleteGradeError } from "./grader";
import type { ModelClient, StructuredRequest } from "./model";
import { rubricFor } from "./rubrics";
import type { RawGrade } from "./schemas";

/** A stand-in model: records each request and answers with `reply` (checked against the schema). */
function fakeModel(reply: (req: StructuredRequest<z.ZodType>) => unknown) {
  const calls: StructuredRequest<z.ZodType>[] = [];
  const client: ModelClient = {
    async structured(req) {
      calls.push(req as StructuredRequest<z.ZodType>);
      const data = req.schema.parse(reply(req as StructuredRequest<z.ZodType>));
      return { data, usage: { model: req.model, inputTokens: 1000, outputTokens: 200 } };
    },
  };
  return { client, calls };
}

const t = (speaker: string, text: string): Turn => ({ speaker, text });
const CALL: Turn[] = [
  t("staff", "Good morning, Bright Smiles Dental, this is Sam."),
  t("caller", "Hi, this is Maria Gonzalez, my dentures keep slipping and my husband Carlos says I should come in."),
  t("staff", "I'm sorry, Maria. We can do a free denture consult Thursday at 10. Can I get a number?"),
  t("caller", "Sure, 480-555-0142."),
  t("staff", "You're all set for Thursday at 10."),
];

function rawGrade(over: Partial<RawGrade> = {}): RawGrade {
  return {
    overall: 4.27,
    skills: rubricFor("DENTURE").skills.map((s) => ({ key: s.key, score: 4.44, reasoning: `Handled ${s.name.toLowerCase()} well with [CALLER].` })),
    wins: ["Used [CALLER]'s name", "Booked a firm time"],
    misses: ["Could have asked how long the dentures have slipped"],
    replacement_phrases: [{ from: "Can I get a number?", to: "What's the best number to reach you?" }],
    coaching: "Acknowledge the embarrassment before moving to scheduling.",
    next_scenario: "A denture caller worried about cost",
    narrative: "Warm, quick booking of a denture consult.",
    booked: true,
    disposition: "booked",
    lead_states: [{ state: "eager", evidence: "my dentures keep slipping" }],
    primary_blocker: "none",
    booked_commitment: "firm",
    deposit_discussed: false,
    appointment_framed_correctly: true,
    risk_flags: [],
    recoverable: true,
    next_action: "Send a reminder text the day before",
    transcript_quality: "good",
    personal_details_seen: [],
    ...over,
  };
}

test("the quick check uses Haiku, offers only the practice's call types, and passes no real names", async () => {
  const masked = await maskCall(CALL, { caller: { name: "Maria Gonzalez" }, keep: { staff: ["Sam Ortiz"], practice: ["Bright Smiles Dental"] } });
  const m = fakeModel(() => ({ is_opportunity: true, call_reason: "existing_patient_treatment", call_type: "DENTURE", direction: "inbound", staff_first_name: "Sam", confidence: "high" }));
  const { triage } = await triageCall(m.client, { turns: masked.turns, services: ["IMPLANT", "DENTURE"], practiceName: "Bright Smiles Dental", direction: "inbound", durationSeconds: 95 });
  assert.equal(triage.call_type, "DENTURE");
  assert.equal(triage.staff_first_name, "Sam");
  const req = m.calls[0];
  assert.match(req.model, /^us\.anthropic\.claude-haiku-4-5/);
  assert.ok(!req.thinking);
  assert.match(req.system, /- IMPLANT: /);
  assert.match(req.system, /- DENTURE: /);
  assert.ok(!req.system.includes("- ORTHO"));
  assert.ok(!req.user.includes("Maria") && !req.user.includes("0142") && !req.user.includes("Gonzalez"), req.user);
  // the schema refuses a call type the practice doesn't offer
  const bad = fakeModel(() => ({ is_opportunity: true, call_reason: "new_patient", call_type: "ORTHO", direction: "inbound", staff_first_name: "", confidence: "low" }));
  await assert.rejects(triageCall(bad.client, { turns: masked.turns, services: ["IMPLANT", "DENTURE"], direction: "inbound", durationSeconds: 95 }));
});

test("grading uses Sonnet 4.6 with the call type's own rubric, good-call guidance and direction", async () => {
  const masked = await maskCall(CALL, { caller: { name: "Maria Gonzalez" }, keep: { staff: ["Sam Ortiz"], practice: ["Bright Smiles Dental"] } });
  const m = fakeModel(() => rawGrade());
  const { grade, usage } = await gradeCall(m.client, { turns: masked.turns, service: "DENTURE", direction: "inbound", durationSeconds: 95, practiceName: "Bright Smiles Dental", staffFirstName: "Sam" });
  const req = m.calls[0];
  assert.match(req.model, /^us\.anthropic\.claude-sonnet-4-6/);
  assert.equal(req.thinking, true);
  assert.equal(req.effort, "medium");
  for (const s of rubricFor("DENTURE").skills) assert.ok(req.system.includes(`. ${s.key} (`), `rubric skill missing: ${s.key}`);
  assert.ok(req.system.includes(rubricFor("DENTURE").goodCallText.trim().slice(0, 60)));
  assert.match(req.system, /INCOMING call/);
  assert.match(req.system, /PRIVACY CHECK/);
  assert.match(req.user, /STAFF: Good morning, Bright Smiles Dental, this is Sam\./);
  assert.match(req.user, /CALLER: Hi, this is \[CALLER\]/);
  assert.ok(!req.user.includes("Gonzalez") && !req.user.includes("480-555"), req.user);
  // scores clamped to one decimal, skills named from the rubric, outcome mapped
  assert.equal(grade.overall, 4.3);
  assert.equal(grade.rubricId, "denture.v1");
  assert.equal(grade.skills.length, 8);
  assert.ok(grade.skills.every((s) => s.score === 4.4 && s.name));
  assert.deepEqual(grade.outcome.bookedQuality, { commitment: "firm", depositDiscussed: false, framedCorrectly: true, riskFlags: [] });
  assert.equal(usage.inputTokens, 1000);
});

test("outgoing calls get outgoing framing; the implant rubric has no good-call block", async () => {
  const m = fakeModel(() => rawGrade({ skills: rubricFor("IMPLANT").skills.map((s) => ({ key: s.key, score: 3, reasoning: "ok" })) }));
  await gradeCall(m.client, { turns: CALL, service: "IMPLANT", direction: "outbound", durationSeconds: 60 });
  assert.match(m.calls[0].system, /OUTGOING call/);
  assert.ok(!m.calls[0].system.includes("What a strong"));
});

test("a grade that skips a rubric skill is refused (the call is retried, never stored half-graded)", async () => {
  const m = fakeModel(() => rawGrade({ skills: rubricFor("DENTURE").skills.slice(1).map((s) => ({ key: s.key, score: 4, reasoning: "ok" })) }));
  await assert.rejects(gradeCall(m.client, { turns: CALL, service: "DENTURE", direction: "inbound", durationSeconds: 95 }), IncompleteGradeError);
});

test("details the grader still saw are masked in the transcript and scrubbed from every note", async () => {
  const masked = await maskCall(CALL, { caller: { name: "Maria Gonzalez" }, keep: { staff: ["Sam Ortiz"], practice: ["Bright Smiles Dental"] } });
  assert.match(masked.turns[1].text, /husband Carlos/); // no detector here, so it slipped through
  const m = fakeModel(() =>
    rawGrade({
      wins: ["Picked up that Carlos encouraged the call"],
      lead_states: [{ state: "eager", evidence: "my husband Carlos says I should come in" }],
      personal_details_seen: [{ text: "Carlos", kind: "PERSON" }, { text: "Thursday at 10", kind: "DATE" }],
    }),
  );
  const { grade, leftovers } = await gradeCall(m.client, { turns: masked.turns, service: "DENTURE", direction: "inbound", durationSeconds: 95 });
  const done = finalizeGrade(grade, masked, leftovers);
  assert.equal(done.missesMasked, 1); // "Thursday at 10" is a time: never masked
  assert.match(done.mask.turns[1].text, /husband \[PERSON_1\] says/);
  assert.match(done.mask.turns[2].text, /Thursday at 10/);
  assert.equal(done.grade.wins[0], "Picked up that [PERSON_1] encouraged the call");
  assert.equal(done.grade.outcome.leadStates[0].evidence, "my husband [PERSON_1] says I should come in");
});
