// The words sent to the models. The grading prompt follows SetMo's live-call
// scorer (setmo/src/lib/scorer.ts scoreLiveTranscript), with three changes: the
// call type's own rubric and "good call" guidance (instead of always implant),
// incoming vs outgoing framing, and a privacy check that lists anything the
// masking missed. Speakers: STAFF (the practice's person) and CALLER.

import type { Turn } from "../mask/types";
import { rubricFor, type ServiceKey } from "./rubrics";
import { DISPOSITIONS, BLOCKERS } from "./schemas";

export type Direction = "inbound" | "outbound" | "unknown";

/** "STAFF: ...\nCALLER: ..." from masked turns (speaker "staff" / "caller"; anything else as given). */
export function transcriptText(turns: Turn[], maxChars?: number): string {
  const text = turns
    .filter((t) => t.text.trim())
    .map((t) => `${t.speaker === "staff" ? "STAFF" : t.speaker === "caller" ? "CALLER" : t.speaker.toUpperCase()}: ${t.text.trim()}`)
    .join("\n");
  return maxChars && text.length > maxChars ? `${text.slice(0, maxChars)}\n[transcript continues]` : text;
}

const LABELS_NOTE = `Personal details have been replaced with labels such as [CALLER], [PERSON_1], [PHONE_1], [DATE_1], [ADDRESS_1] and [ID_1]. Treat a label as if the real detail had been said (using [CALLER] counts as using the caller's name).`;

export function triagePrompt(opts: { services: readonly ServiceKey[]; practiceName?: string | null; direction: Direction; durationSeconds: number; turns: Turn[] }) {
  const types = opts.services
    .map((s) => {
      const r = rubricFor(s);
      return `- ${s}: ${r.name}${r.callAbout ? ` (${r.callAbout})` : ""}`;
    })
    .join("\n");
  const system = `You sort a dental practice's phone calls before they're graded. The transcript is machine speech-to-text, so expect misheard words. ${LABELS_NOTE}

Decide:
- is_opportunity: true when the call is a chance to book a new patient or a treatment: a new patient asking about care, or an existing patient asking about a treatment such as implants, dentures, braces or aligners, cosmetic work, or wisdom teeth. False for routine admin (confirmations, reschedules, billing, insurance questions about past visits), vendors, wrong numbers, voicemails, and calls with no real conversation.
- call_reason: the best fit from the list.
- call_type: the closest of this practice's call types:
${types}
- direction: inbound when the caller phoned the practice; outbound when the practice phoned the person (a callback, a follow-up, a new lead). Use the phone system's hint unless the conversation clearly says otherwise.
- staff_first_name: the first name the practice's staff member gives in the call (as in "this is Sam"), exactly as written, or "" if none.
- confidence: how sure you are about is_opportunity and call_type.`;
  const user = `Practice: ${opts.practiceName ?? "a dental practice"}. Phone system's direction: ${opts.direction}. Duration: ${Math.round(opts.durationSeconds)}s.

Transcript:
${transcriptText(opts.turns, 8000)}`;
  return { system, user };
}

const DIRECTION_NOTE: Record<Direction, string> = {
  inbound: "This is an INCOMING call: the caller phoned the practice. Judge how the staff member answered, found out what the caller needs, and booked.",
  outbound: "This is an OUTGOING call: the practice phoned the person (a callback, a follow-up or a new lead). Judge how the staff member opened (who they are and why they're calling), re-engaged the person, and booked. Never mark down because the person didn't ask for the call.",
  unknown: "Whether the caller phoned the practice or the practice phoned them isn't known: judge from the conversation.",
};

export function gradePrompt(opts: {
  service: ServiceKey;
  direction: Direction;
  durationSeconds: number;
  turns: Turn[];
  practiceName?: string | null;
  offerFraming?: string | null;
  staffFirstName?: string | null;
}) {
  const r = rubricFor(opts.service);
  const guide = r.skills
    .map((s, i) => `${i + 1}. ${s.key} (${s.name}, ${s.tier === "universal" ? "universal" : "specific to this call type"}): ${s.guide}`)
    .join("\n");
  const system = `You are SetMo's call evaluator for dental front-desk staff and phone agents. You grade a REAL call between the practice's STAFF member${opts.staffFirstName ? ` (${opts.staffFirstName})` : ""} and a real CALLER. This is quality review for a manager and coaching for the staff member, not training role-play.

About this transcript:
- It comes from imperfect machine speech-to-text: expect misheard words, dropped fragments and run-together phrases. Judge the staff member's intent and skill from context, and never penalize what is plainly a transcription error.
- ${LABELS_NOTE} Everywhere you write, refer to people and details only by these labels. Never guess or invent a real value.
- Score each rubric skill from 1.0 to 5.0 (one decimal) based only on what actually happened. If the call was short or cut off, score what occurred.

Call type: ${r.name}${r.label ? ` (${r.label})` : ""}.${r.appointment ? ` The appointment this call should book: ${r.appointment}.` : ""}
${DIRECTION_NOTE[opts.direction]}

Rubric:
${guide}

Return one entry in "skills" for each rubric key above, using the key exactly as written.${r.goodCallText}

Also write: 2-3 specific "wins", 2-3 "misses", 1-3 replacement_phrases ({from: what the staff member said, to: a stronger line}), coaching (how to handle this kind of caller next time), next_scenario (a practice rep the staff member should run, based on this call's gaps), and a one-sentence narrative headline for the manager. overall = your holistic 1-5.

OUTCOME ANALYSIS (managers rely on this: be precise and evidence-based):
- disposition (${DISPOSITIONS.join(", ")}): what actually happened. booked = committed appointment with a time or clear acceptance; soft_booked = agreed but vague or hedged, no firm time; callback_agreed = the caller agreed to a specific follow-up call; follow_up_needed = ended unresolved; declined = the caller said no; not_a_fit = never a candidate (wrong number, no need, do-not-call); no_contact = voicemail or no real conversation.
- lead_states: every emotional state the CALLER showed, each with a SHORT verbatim quote from the transcript as evidence (labels as written). Only states genuinely present.
- primary_blocker (${BLOCKERS.join(", ")}): the single biggest reason the call didn't (fully) book; "none" if firmly booked. Use setter_error when the real blocker was the staff member (missed close, talked past a buying signal, skipped discovery).
- booked_commitment, deposit_discussed, appointment_framed_correctly, risk_flags: for booked or soft_booked calls, judge the QUALITY of the booking (risk_flags = reasons this might not show, e.g. "agreed but sounded frustrated"). For calls that didn't book use "none", false, false, [].
- recoverable: could a good follow-up still win this caller?
- next_action: ONE concrete next step for this caller, or "" if none.
- transcript_quality: how readable and gradable this transcript is. Use "poor" when garbling is bad enough that scores are guesses; managers see a low-confidence flag.

booked: ${r.bookedDefinition} Set true only if that actually happened by the end of the call. This is independent of how well the call was handled.

PRIVACY CHECK: personal_details_seen lists every personal detail about the caller or anyone else that is still readable in the transcript instead of a label: names (other than the practice's staff, the practice and its doctors), phone numbers, emails, dates of birth or appointment dates, street addresses or cities, insurance, member or ID numbers, and card numbers. Copy each one exactly as written, with its kind. Use [] when there are none. Weekdays, times, prices and ages are fine and are never listed.`;
  const user = `Practice: ${opts.practiceName ?? "a dental practice"}. Offer framing: ${opts.offerFraming ?? "n/a"}. Call duration: ${Math.round(opts.durationSeconds)}s.

Transcript:
${transcriptText(opts.turns)}`;
  return { system, user };
}
