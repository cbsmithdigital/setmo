// The quick check and the grade, on a masked call.
import type { Kind, MaskResult, Turn } from "../mask/types";
import { isTimeOnly, maskLeftovers, scrubText } from "../mask/engine";
import { SERVICE_KEYS, rubricFor, type ServiceKey } from "./rubrics";
import { GradeSchema, triageSchema, type Triage, type DISPOSITIONS, type LEAD_STATES, type BLOCKERS } from "./schemas";
import { gradePrompt, triagePrompt, type Direction } from "./prompts";
import { MODELS, gradeEffort, type ModelClient, type Usage } from "./model";

export type { Triage };

/** The quick check: worth grading? which call type? who answered? (Claude Haiku) */
export async function triageCall(
  model: ModelClient,
  input: { turns: Turn[]; services: readonly ServiceKey[]; practiceName?: string | null; direction: Direction; durationSeconds: number },
): Promise<{ triage: Triage; usage: Usage }> {
  const services = input.services.length ? input.services : SERVICE_KEYS;
  const { system, user } = triagePrompt({ ...input, services });
  const { data, usage } = await model.structured({ model: MODELS.triage, system, user, schema: triageSchema(services), maxTokens: 400 });
  return { triage: data, usage };
}

export type CallGrade = {
  rubricId: string;
  service: ServiceKey;
  overall: number;
  booked: boolean;
  skills: { key: string; name: string; tier: string; score: number; reasoning: string }[];
  wins: string[];
  misses: string[];
  phrases: { from: string; to: string }[];
  coaching: string | null;
  nextScenario: string | null;
  narrative: string | null;
  outcome: {
    disposition: (typeof DISPOSITIONS)[number];
    leadStates: { state: (typeof LEAD_STATES)[number]; evidence: string }[];
    primaryBlocker: (typeof BLOCKERS)[number];
    bookedQuality: { commitment: "firm" | "soft"; depositDiscussed: boolean; framedCorrectly: boolean; riskFlags: string[] } | null;
    recoverable: boolean;
    nextAction: string | null;
    transcriptQuality: "good" | "fair" | "poor";
  };
};

export type Leftover = { text: string; kind: Exclude<Kind, "CALLER"> };

/** Thrown when the grader skipped a rubric skill: the call is retried rather
 *  than stored half-graded (SetMo's scorer refuses partial grades the same way). */
export class IncompleteGradeError extends Error {
  constructor(readonly missing: string[]) {
    super(`grade is missing rubric skills: ${missing.join(", ")}`);
  }
}

const clamp = (n: number) => Math.max(1, Math.min(5, Math.round(n * 10) / 10));

/** Grades a masked call against its call type's rubric (Claude Sonnet 4.6). */
export async function gradeCall(
  model: ModelClient,
  input: {
    turns: Turn[];
    service: ServiceKey;
    direction: Direction;
    durationSeconds: number;
    practiceName?: string | null;
    offerFraming?: string | null;
    staffFirstName?: string | null;
  },
): Promise<{ grade: CallGrade; leftovers: Leftover[]; usage: Usage }> {
  const rubric = rubricFor(input.service);
  const { system, user } = gradePrompt(input);
  const { data: o, usage } = await model.structured({ model: MODELS.grade, system, user, schema: GradeSchema, maxTokens: 6000, thinking: true, effort: gradeEffort() });

  const byKey = new Map(o.skills.map((s) => [s.key, s]));
  const missing = rubric.skills.filter((s) => !byKey.has(s.key)).map((s) => s.key);
  if (missing.length) throw new IncompleteGradeError(missing);

  const bookedish = o.disposition === "booked" || o.disposition === "soft_booked";
  const grade: CallGrade = {
    rubricId: rubric.rubricId,
    service: input.service,
    overall: clamp(o.overall),
    booked: o.booked,
    skills: rubric.skills.map((def) => {
      const cell = byKey.get(def.key)!;
      return { key: def.key, name: def.name, tier: def.tier, score: clamp(cell.score), reasoning: cell.reasoning };
    }),
    wins: o.wins.slice(0, 4),
    misses: o.misses.slice(0, 4),
    phrases: o.replacement_phrases.filter((p) => p.from && p.to).slice(0, 3),
    coaching: o.coaching || null,
    nextScenario: o.next_scenario || null,
    narrative: o.narrative || null,
    outcome: {
      disposition: o.disposition,
      leadStates: o.lead_states.slice(0, 6),
      primaryBlocker: o.primary_blocker,
      bookedQuality: bookedish
        ? { commitment: o.booked_commitment === "none" ? "soft" : o.booked_commitment, depositDiscussed: o.deposit_discussed, framedCorrectly: o.appointment_framed_correctly, riskFlags: o.risk_flags.slice(0, 4) }
        : null,
      recoverable: o.recoverable,
      nextAction: o.next_action || null,
      transcriptQuality: o.transcript_quality,
    },
  };
  return { grade, leftovers: o.personal_details_seen, usage };
}

/**
 * After grading: masks what the grader said it could still see (keeping every
 * existing label), then scrubs every note the grader wrote, as the last check
 * before anything is stored. Returns how many misses were masked (for the miss
 * log: a count, never the values).
 */
export function finalizeGrade(grade: CallGrade, mask: MaskResult, leftovers: Leftover[]): { grade: CallGrade; mask: MaskResult; missesMasked: number } {
  // weekdays and times are never masked, even if the grader lists one
  const real = leftovers.filter((l) => l.text.trim().length >= 2 && !isTimeOnly(l.text));
  const { result, added } = maskLeftovers(mask, real);
  const s = (t: string) => scrubText(t, result);
  const sn = (t: string | null) => (t ? s(t) : t);
  return {
    mask: result,
    missesMasked: added,
    grade: {
      ...grade,
      skills: grade.skills.map((k) => ({ ...k, reasoning: s(k.reasoning) })),
      wins: grade.wins.map(s),
      misses: grade.misses.map(s),
      phrases: grade.phrases.map((p) => ({ from: s(p.from), to: s(p.to) })),
      coaching: sn(grade.coaching),
      nextScenario: sn(grade.nextScenario),
      narrative: sn(grade.narrative),
      outcome: {
        ...grade.outcome,
        leadStates: grade.outcome.leadStates.map((l) => ({ ...l, evidence: s(l.evidence) })),
        bookedQuality: grade.outcome.bookedQuality ? { ...grade.outcome.bookedQuality, riskFlags: grade.outcome.bookedQuality.riskFlags.map(s) } : null,
        nextAction: sn(grade.outcome.nextAction),
      },
    },
  };
}
