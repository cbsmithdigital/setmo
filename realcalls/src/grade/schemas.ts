// What the models must return (structured output, validated by zod).
import { z } from "zod";
import { SERVICE_KEYS, type ServiceKey } from "./rubrics";

// The outcome taxonomy SetMo's live-call scorer uses (setmo/src/lib/scorer.ts),
// so real-call outcomes read the same everywhere.
export const DISPOSITIONS = ["booked", "soft_booked", "callback_agreed", "follow_up_needed", "declined", "not_a_fit", "no_contact"] as const;
export const LEAD_STATES = ["frustrated", "nervous", "busy", "confused", "price_shocked", "skeptical", "hesitant_interested", "eager"] as const;
export const BLOCKERS = ["price", "fear", "timing", "decision_maker", "trust", "misunderstanding", "needs_more_info", "setter_error", "none"] as const;

export const CALL_REASONS = [
  "new_patient", // a new patient asking about care
  "existing_patient_treatment", // an existing patient asking about a treatment
  "existing_patient_routine", // routine care for an existing patient (cleaning, checkup)
  "reschedule_or_cancel",
  "billing_or_insurance",
  "wrong_number",
  "voicemail_or_no_conversation",
  "vendor_or_solicitor",
  "other",
] as const;

/** The quick check. `services` limits call_type to what this practice offers. */
export function triageSchema(services: readonly ServiceKey[]) {
  const types = (services.length ? services : SERVICE_KEYS) as unknown as [ServiceKey, ...ServiceKey[]];
  return z.object({
    is_opportunity: z.boolean(),
    call_reason: z.enum(CALL_REASONS),
    call_type: z.enum(types),
    direction: z.enum(["inbound", "outbound", "unknown"]),
    staff_first_name: z.string(),
    confidence: z.enum(["high", "medium", "low"]),
  });
}
export type Triage = z.infer<ReturnType<typeof triageSchema>>;

export const LEFTOVER_KINDS = ["PERSON", "PHONE", "EMAIL", "DATE", "ADDRESS", "ID", "CARD"] as const;

export const GradeSchema = z.object({
  overall: z.number(),
  skills: z.array(z.object({ key: z.string(), score: z.number(), reasoning: z.string() })),
  wins: z.array(z.string()),
  misses: z.array(z.string()),
  replacement_phrases: z.array(z.object({ from: z.string(), to: z.string() })),
  coaching: z.string(),
  next_scenario: z.string(),
  narrative: z.string(),
  booked: z.boolean(),
  disposition: z.enum(DISPOSITIONS),
  lead_states: z.array(z.object({ state: z.enum(LEAD_STATES), evidence: z.string() })),
  primary_blocker: z.enum(BLOCKERS),
  booked_commitment: z.enum(["firm", "soft", "none"]),
  deposit_discussed: z.boolean(),
  appointment_framed_correctly: z.boolean(),
  risk_flags: z.array(z.string()),
  recoverable: z.boolean(),
  next_action: z.string(),
  transcript_quality: z.enum(["good", "fair", "poor"]),
  /** Anything personal still readable instead of a label (the masking's misses). */
  personal_details_seen: z.array(z.object({ text: z.string(), kind: z.enum(LEFTOVER_KINDS) })),
});
export type RawGrade = z.infer<typeof GradeSchema>;
