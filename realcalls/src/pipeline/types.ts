// What the pipeline works with. Settings and the roster come from SetMo (no
// patient data); the call comes from a phone system (patient data, stays here).
import type { CallerDetails, Kind, Language, MaskKey, Turn } from "../mask/types";
import type { ServiceKey } from "../grade/rubrics";
import type { CallGrade } from "../grade/grader";
import type { Usage } from "../grade/model";

export type Direction = "inbound" | "outbound" | "unknown";
export type Source = "upload" | "api" | "callrail" | "ghl";

/** One customer's real-call settings, synced from SetMo. */
export type CustomerSettings = {
  customerId: string;
  /** When the customer's BAA was recorded in SetMo. Nothing is processed without it. */
  baaSignedAt: string | null;
  enabled: boolean;
  /** Call types this customer offers (the quick check picks among them). */
  services: ServiceKey[];
  /** Days the masked transcript and key are kept (7–60, default 30). */
  keepDays: number;
  /** Fill real names back in on screen during the keep window. */
  namesOnScreen: boolean;
  /** Graded calls allowed per calendar month (UTC), or null for no cap. */
  monthlyCap: number | null;
  filters: { lines: string[]; newCallersOnly: boolean; minSeconds: number };
  /** Each office, with the ids sources use for it (GHL location, CallRail company). */
  offices: { id: string; name: string; offerFraming?: string | null; lines?: string[]; ghlLocationId?: string | null; callrailCompanyId?: string | null }[];
  /** Left unmasked: the practice's names and its doctors. */
  practiceNames: string[];
  doctorNames: string[];
};

/** A staff member from SetMo's roster (workforce, not patient data). */
export type StaffMember = {
  userId: string;
  officeId: string;
  firstName: string;
  lastName: string;
  /** The phone system's ids for this person (user id, extension). */
  phoneSystemIds: string[];
  /** Phone lines that are only theirs. */
  lines: string[];
};

/** A call as intake hands it over. */
export type CallMeta = {
  callId: string;
  customerId: string;
  officeId: string | null;
  source: Source;
  externalId: string | null;
  receivedAt: string;
  startedAt: string | null;
  durationSeconds: number;
  direction: Direction;
  /** The practice's line on the call (dialed, or calling out from). */
  practiceLine?: string | null;
  /** The phone that picked up, when the source says (CallRail's business_phone_number). */
  answeredLine?: string | null;
  phoneSystemUserId?: string | null;
  /** The source says this is the caller's first call (CallRail's first_call). */
  firstCall?: boolean | null;
  caller?: CallerDetails;
  language?: Language;
};

/** How the call was tied to a staff member ("manual": a manager assigned it). */
export type StaffMatch = { userId: string | null; firstName: string | null; how: "phone_user" | "line" | "greeting" | "manual" | "none" };

export type FilterReason = "too_short" | "not_a_tracked_line" | "returning_caller" | "monthly_cap";

export type CallStatus = "rejected" | "filtered" | "skipped" | "graded" | "failed";

/** What's stored about every call: no call words, only ids, statuses, counts, and
 *  (for graded calls) the grade, whose notes carry labels, never real values. */
export type CallRecord = {
  callId: string;
  customerId: string;
  officeId: string | null;
  source: Source;
  externalId: string | null;
  receivedAt: string;
  startedAt: string | null;
  durationSeconds: number;
  direction: Direction;
  status: CallStatus;
  reason?: FilterReason | "no_baa" | "turned_off" | "not_an_opportunity" | "transcription_failed";
  staff: StaffMatch;
  triage?: { isOpportunity: boolean; callReason: string; callType: ServiceKey; confidence: string };
  grade?: CallGrade;
  maskCounts?: Partial<Record<Kind, number>>;
  missesMasked?: number;
  usage: Usage[];
  /** When the masked transcript and key are deleted (graded calls). */
  expiresAt?: string;
};

/** Where the pipeline keeps things (DynamoDB in the box; memory in tests). */
export interface CallStore {
  /** Graded calls so far this month for a customer. */
  gradedThisMonth(customerId: string, month: string): Promise<number>;
  /** Saves the record; for graded calls also the masked transcript and (separately, encrypted) the key. */
  save(record: CallRecord, private_?: { transcript: Turn[]; key: MaskKey; expiresAt: Date }): Promise<void>;
  addGraded(customerId: string, month: string): Promise<void>;
}
