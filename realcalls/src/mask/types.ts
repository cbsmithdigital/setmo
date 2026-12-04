// Types for masking a call transcript before any AI model reads it.

export type Turn = { speaker: string; text: string; start?: number; end?: number };

/** What gets masked: the caller's own name, other people's names, phone numbers,
 *  emails, dates, addresses, ID numbers (insurance, member, SSN, account) and
 *  card numbers. Weekdays and times stay ("Tuesday at 3" matters for grading),
 *  and so do prices, ages and the practice's own people. */
export type Kind = "CALLER" | "PERSON" | "PHONE" | "EMAIL" | "DATE" | "ADDRESS" | "ID" | "CARD";

export const KINDS: Kind[] = ["CALLER", "PERSON", "PHONE", "EMAIL", "DATE", "ADDRESS", "ID", "CARD"];

/** The caller's details as the phone system or practice software sends them. */
export type CallerDetails = {
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  email?: string | null;
};

/** Left as-is even where a detector would flag them: the practice's people,
 *  the practice itself, its doctors, anything else named here. */
export type KeepList = {
  staff?: string[];
  practice?: string[];
  doctors?: string[];
  other?: string[];
};

export type Language = "en" | "es";

/** A personal detail a detector found, as offsets into the text it was given. */
export type DetectedEntity = { type: string; start: number; end: number; score: number };

/** A PII detector (Amazon Comprehend in the box; a fake in tests). It is not a
 *  generative model: it only points at personal details. */
export interface PiiDetector {
  detect(text: string, language: Language): Promise<DetectedEntity[]>;
}

export type MaskOptions = {
  caller?: CallerDetails;
  /** Other known values to mask, e.g. the patient's name from the practice's system. */
  known?: { value: string; kind: Kind }[];
  keep?: KeepList;
  detector?: PiiDetector | null;
  language?: Language;
  /** The detector's confidence floor (0 to 1). Default 0.6. */
  minScore?: number;
};

/** What it takes to put the real values back. Stored apart from the masked
 *  transcript, encrypted, and deleted with it. */
export type MaskKey = {
  version: 1;
  /** Label → its kind and one real value (for filling labels into the grader's notes). */
  labels: Record<string, { kind: Kind; value: string }>;
  /** Per turn, the exact original text behind each label, in order of appearance. */
  originals: string[][];
};

export type MaskResult = {
  turns: Turn[];
  key: MaskKey;
  /** How many details of each kind were masked (counts only: safe to log). */
  counts: Partial<Record<Kind, number>>;
};
