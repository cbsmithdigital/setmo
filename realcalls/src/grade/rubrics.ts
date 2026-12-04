// SetMo's call-type rubrics, copied by scripts/export-rubrics.ts so real calls
// are graded exactly like practice calls. Never edit rubrics.json by hand.
import data from "./rubrics.json" with { type: "json" };

export const SERVICE_KEYS = ["IMPLANT", "DENTURE", "COSMETIC", "ORTHO", "WISDOM", "GENERAL"] as const;
export type ServiceKey = (typeof SERVICE_KEYS)[number];

export type RubricSkill = { key: string; name: string; tier: string; guide: string };
export type RubricDef = {
  name: string;
  rubricId: string;
  family: string;
  label: string | null;
  callAbout: string | null;
  appointment: string | null;
  skills: RubricSkill[];
  bookedDefinition: string;
  /** The "what a strong call looks like" text, as SetMo's practice scorer writes it. */
  goodCallText: string;
};

const SERVICES = data.services as Record<ServiceKey, RubricDef>;

export function isServiceKey(s: string): s is ServiceKey {
  return (SERVICE_KEYS as readonly string[]).includes(s);
}

/** Skills every call type's rubric has (rapport, listening, objections, confidence,
 *  closing). Only these go to SetMo in the staff numbers: a skill that only one
 *  call type has would say what the caller phoned about. */
export const SHARED_SKILL_KEYS: readonly string[] = SERVICE_KEYS.map((k) => SERVICES[k].skills.map((s) => s.key)).reduce((a, b) => a.filter((key) => b.includes(key)));

/** The rubric for a call type. Like SetMo, anything unknown falls back to implant. */
export function rubricFor(service: string): RubricDef {
  return isServiceKey(service) ? SERVICES[service] : SERVICES.IMPLANT;
}
