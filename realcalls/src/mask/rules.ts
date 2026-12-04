// The masking rules. Each finds personal details in one turn and claims them.
// They run on a folded copy (lowercase, no accents) where anything already
// claimed or kept is blanked, so a later rule never matches inside it.

import type { Kind } from "./types";
import {
  fold, escapeRe, phraseRe, wordsOf, MONTHS, MONTH_ABBR, ORDINAL_WORDS, DAY_WORDS_ES, DIGIT_WORDS, NUMBER_WORDS,
  NOT_AN_ID_AFTER, STREET_SUFFIXES, US_STATES, NOT_A_NAME,
} from "./text";

export type Span = { start: number; end: number; kind: Kind };

/** When two details overlap they become one, labeled by the stronger kind. */
export const PRECEDENCE: Kind[] = ["CALLER", "CARD", "ID", "PHONE", "EMAIL", "ADDRESS", "DATE", "PERSON"];

const BLANK = "\u0000";

/** One turn while it's being masked. */
export class Work {
  readonly folded: string;
  private blankF: string;
  private blankO: string;
  readonly spans: Span[] = [];
  readonly kept: { start: number; end: number }[] = [];

  constructor(readonly orig: string) {
    this.folded = fold(orig);
    this.blankF = this.folded;
    this.blankO = orig;
  }
  /** Folded, with claimed and kept stretches blanked. */
  get f() { return this.blankF; }
  /** Original case, same blanking. */
  get o() { return this.blankO; }

  private blank(start: number, end: number) {
    const fill = BLANK.repeat(end - start);
    this.blankF = this.blankF.slice(0, start) + fill + this.blankF.slice(end);
    this.blankO = this.blankO.slice(0, start) + fill + this.blankO.slice(end);
  }
  /** Marks a stretch as a personal detail. Edges are trimmed of spaces and stray
   *  punctuation, but a bracket pair stays whole: "(480) 555-0142". */
  claim(start: number, end: number, kind: Kind) {
    const o = this.orig;
    while (start < end && (/[\s.,;:!?'"\-)]/.test(o[start]) || (o[start] === "(" && !o.slice(start, end).includes(")")))) start++;
    while (end > start && (/[\s.,;:!?'"\-(]/.test(o[end - 1]) || (o[end - 1] === ")" && !o.slice(start, end - 1).includes("(")))) end--;
    if (end <= start || !this.free(start, end)) return false;
    this.spans.push({ start, end, kind });
    this.blank(start, end);
    return true;
  }
  /** Like claim, but a stretch overlapping details already claimed merges with
   *  them into one (the union is masked, labeled by the stronger kind). */
  claimMerge(start: number, end: number, kind: Kind) {
    const o = this.orig;
    while (start < end && /[\s.,;:!?'"\-)]/.test(o[start])) start++;
    while (end > start && /[\s.,;:!?'"\-(]/.test(o[end - 1])) end--;
    if (end <= start) return false;
    const over = this.spans.filter((s) => s.start < end && start < s.end);
    if (!over.length) return this.claim(start, end, kind);
    const ns = Math.min(start, ...over.map((s) => s.start));
    const ne = Math.max(end, ...over.map((s) => s.end));
    const k = [kind, ...over.map((s) => s.kind)].sort((a, b) => PRECEDENCE.indexOf(a) - PRECEDENCE.indexOf(b))[0];
    for (const s of over) this.spans.splice(this.spans.indexOf(s), 1);
    this.spans.push({ start: ns, end: ne, kind: k });
    this.blank(ns, ne);
    return true;
  }
  /** Marks a stretch as never to be masked (the practice's people and names). */
  keep(start: number, end: number) {
    this.kept.push({ start, end });
    this.blank(start, end);
  }
  free(start: number, end: number) {
    return !this.blankF.slice(start, end).includes(BLANK);
  }
}

const alt = (words: string[]) => words.map((w) => escapeRe(w).replace(/ /g, "[\\s-]+")).join("|");
const isUpper = (c: string | undefined) => Boolean(c && /\p{Lu}/u.test(c));

// ---- known values: the caller's name, email, anything else the call details give us ----

/** Claims every whole-word match of `phrase`. With `needsCapital`, a match only
 *  counts where the original starts with a capital letter (so a caller named
 *  "Will Price" doesn't mask "the price will be"). */
export function claimPhrase(w: Work, phrase: string, kind: Kind, needsCapital = false) {
  const re = phraseRe(phrase);
  if (!re) return;
  for (const m of w.f.matchAll(re)) {
    if (needsCapital && !isUpper(w.orig[m.index!])) continue;
    w.claim(m.index!, m.index! + m[0].length, kind);
  }
}

/** Keeps every whole-word match of `phrase` (never masked). */
export function keepPhrase(w: Work, phrase: string) {
  const re = phraseRe(phrase);
  if (!re) return;
  for (const m of w.f.matchAll(re)) {
    if (w.free(m.index!, m.index! + m[0].length)) w.keep(m.index!, m.index! + m[0].length);
  }
}

export function claimLiteral(w: Work, value: string, kind: Kind) {
  const v = fold(value.trim());
  if (v.length < 3) return;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(v)}(?![\\p{L}\\p{N}])`, "gu");
  for (const m of w.f.matchAll(re)) w.claim(m.index!, m.index! + m[0].length, kind);
}

// ---- emails ----

const EMAIL_WRITTEN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g;
const EMAIL_SPOKEN = /(?<![\p{L}\p{N}])[a-z0-9._-]+(?:\s+(?:dot|underscore|dash|punto|guion)\s+[a-z0-9]+)*\s+(?:at|arroba)\s+[a-z0-9-]+(?:\s+(?:dot|punto)\s+[a-z]{2,})+(?![\p{L}\p{N}])/gu;
const EMAIL_CUE = /(?<![\p{L}\p{N}])(?:e-?mail|correo)(?:\s+(?:address|is|es|electronico|would be))*\s*:?\s+/gu;
const DOMAIN_END = /(?:\s+(?:dot|punto)\s+|\.)(?:com|net|org|edu|gov|us|mx|io|co|info|biz)(?![\p{L}\p{N}])/u;

export function emailRules(w: Work) {
  for (const m of w.f.matchAll(EMAIL_WRITTEN)) w.claim(m.index!, m.index! + m[0].length, "EMAIL");
  // "my email is maria gonzalez eighty five at gmail dot com": from the cue to the domain
  for (const m of w.f.matchAll(EMAIL_CUE)) {
    const from = m.index! + m[0].length;
    const rest = w.f.slice(from, from + 100);
    const end = rest.match(DOMAIN_END);
    if (end && /(?:\s(?:at|arroba)\s|@)/.test(rest.slice(0, end.index! + 1))) w.claim(from, from + end.index! + end[0].length, "EMAIL");
  }
  for (const m of w.f.matchAll(EMAIL_SPOKEN)) w.claim(m.index!, m.index! + m[0].length, "EMAIL");
}

// ---- dates (weekdays and times are left alone) ----

const MON = `(?:${alt([...MONTHS, ...MONTH_ABBR])})\\.?`;
const MES = `(?:${alt(MONTHS.slice(12))})`;
const ORD_STRICT = `(?:\\d{1,2}(?:st|nd|rd|th)|${alt(ORDINAL_WORDS)})`;
const DAY = `(?:\\d{1,2}(?:st|nd|rd|th)?|${alt(ORDINAL_WORDS)})`;
const YEAR = `(?:\\d{4}|'?\\d{2})`;
const DATE_PATTERNS: RegExp[] = [
  new RegExp(`\\b${MON}\\s+${DAY}(?:(?:\\s*,\\s*|\\s+)(?:of\\s+)?${YEAR})?\\b`, "g"), // march 3rd, 1985
  new RegExp(`\\b(?:the\\s+)?${ORD_STRICT}\\s+(?:of\\s+)?${MON}(?:(?:\\s*,\\s*|\\s+)${YEAR})?\\b`, "g"), // the 3rd of march
  new RegExp(`\\b${MON}\\s+(?:of\\s+)?(?:19|20)\\d{2}\\b`, "g"), // march of 1985
  new RegExp(`\\b(?:el\\s+)?(?:\\d{1,2}|${alt(DAY_WORDS_ES)}|primero)\\s+de\\s+${MES}(?:\\s+(?:de|del)\\s+\\d{2,4})?\\b`, "g"), // 3 de marzo de 1985
  /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, // 3/12, 3/12/85
  /\b\d{1,2}[-.]\d{1,2}[-.]\d{2,4}\b/g, // 03-12-1985
  /\b\d{4}-\d{1,2}-\d{1,2}\b/g, // 1985-03-12
];
// "on the 15th" (but not "the 2nd visit")
const ORDINAL_DAY = /\b(?:on\s+)?the\s+(\d{1,2})(?:st|nd|rd|th)\b(?!\s+(?:floor|time|visit|tooth|teeth|grade|century|street|st|avenue|ave|row|place|option|one|implant|appointment|step|stage|round|try|year|month|week|day|cleaning|consult))/g;

export function dateRules(w: Work, caseAware: boolean) {
  for (const re of DATE_PATTERNS) {
    for (const m of w.f.matchAll(re)) {
      // "may" and "mar" are also everyday words: in a properly-cased transcript
      // they only count as months when capitalized.
      const first = m[0].split(/\s+/)[0].replace(/\.$/, "");
      if (caseAware && (first === "may" || first === "mar") && !isUpper(w.orig[m.index!])) continue;
      w.claim(m.index!, m.index! + m[0].length, "DATE");
    }
  }
  for (const m of w.f.matchAll(ORDINAL_DAY)) {
    const day = Number(m[1]);
    if (day >= 1 && day <= 31) w.claim(m.index!, m.index! + m[0].length, "DATE");
  }
}

// ---- addresses ----

const SUFFIX = alt(STREET_SUFFIXES);
const ADDRESS_PATTERNS: RegExp[] = [
  new RegExp(`\\b\\d{1,6}\\s+(?:(?:[nsew]|north|south|east|west)\\.?\\s+)?(?:[a-z0-9']+\\s+){1,3}?(?:${SUFFIX})\\b\\.?(?:\\s*,?\\s*(?:apt|apartment|unit|suite|ste|#)\\.?\\s*[a-z0-9-]+)?`, "g"),
  /\bp\.?\s*o\.?\s*box\s+\d+\b/g,
  /\b(?:calle|avenida|av|camino|carretera|colonia|col)\.?\s+(?:[a-z0-9']+\s+){0,4}?(?:numero\s+|no\.?\s*|#\s*)?\d{1,6}\b/g,
  new RegExp(`\\b(?:${US_STATES.join("|")})\\.?,?\\s+\\d{5}(?:-\\d{4})?\\b`, "g"),
  /\b(?:on|en)\s+[a-z]+(?:\s+[a-z]+)?\s+(?:street|avenue|road|boulevard|drive|lane|court|calle|avenida)\b/g,
];
const ZIP_CUE = /\b(?:zip(?:\s*code)?|postal\s+code|codigo\s+postal)\s*(?:is|es|:)?\s*(\d{5}(?:-\d{4})?)\b/dg;

export function addressRules(w: Work) {
  for (const re of ADDRESS_PATTERNS) {
    for (const m of w.f.matchAll(re)) {
      let start = m.index!;
      if (/^(?:on|en)\s/.test(m[0])) start += m[0].indexOf(" ") + 1; // "on Elm Street": just the street
      w.claim(start, m.index! + m[0].length, "ADDRESS");
    }
  }
  for (const m of w.f.matchAll(ZIP_CUE)) {
    const [s, e] = m.indices![1];
    w.claim(s, e, "ADDRESS");
  }
}

// ---- numbers: phones, cards, IDs (written or spoken) ----

type Tok = { s: number; e: number; t: string };
// Words and digit groups only: punctuation lives in the gaps between them, so
// "(480) 555-0142" and "five five five, oh one" read as one run.
const TOKEN = /\d+|[a-z]+(?:'[a-z]+)?/g;
const tokens = (text: string): Tok[] => [...text.matchAll(TOKEN)].map((m) => ({ s: m.index!, e: m.index! + m[0].length, t: m[0] }));

/** Digits of a spoken or written number: "five five five" → "555", "double 7" → "77". */
export function digitsOf(text: string): string {
  let out = "";
  let repeat = 1;
  for (const { t } of tokens(fold(text))) {
    if (t === "double") { repeat = 2; continue; }
    if (t === "triple") { repeat = 3; continue; }
    const d = /^\d+$/.test(t) ? t : DIGIT_WORDS[t];
    if (d === undefined) continue;
    out += repeat > 1 && d.length === 1 ? d.repeat(repeat) : d;
    repeat = 1;
  }
  return out;
}

const isDigitish = (t: string) => /^\d+$/.test(t) || t in DIGIT_WORDS;
/** Words that make a nearby number an ID rather than a phone number. */
const ID_WORDS = new Set(["id", "member", "policy", "group", "account", "ssn", "social", "card", "insurance", "subscriber", "license", "medicaid", "medicare", "seguro", "poliza", "cuenta", "tarjeta"]);

function luhn(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

export function numberRules(w: Work) {
  const toks = tokens(w.f);
  let i = 0;
  while (i < toks.length) {
    const startTok = toks[i];
    const lead = startTok.t === "double" || startTok.t === "triple";
    if (!isDigitish(startTok.t) && !(lead && toks[i + 1] && isDigitish(toks[i + 1].t))) { i++; continue; }
    let j = i;
    while (j + 1 < toks.length) {
      const gap = w.f.slice(toks[j].e, toks[j + 1].s);
      const next = toks[j + 1].t;
      const nextOk = isDigitish(next) || ((next === "double" || next === "triple") && toks[j + 2] && isDigitish(toks[j + 2].t));
      if (!nextOk || gap.length > 3 || !/^[\s,.\-()]*$/.test(gap)) break;
      j++;
    }
    let s = startTok.s;
    const e = toks[j].e;
    const raw = w.f.slice(s, e);
    const digits = digitsOf(raw);
    const before = toks.slice(Math.max(0, i - 4), i).map((x) => x.t);
    const after = toks.slice(j + 1, j + 3).map((x) => x.t);
    const money = /\$\s*$/.test(w.f.slice(Math.max(0, s - 3), s)) || NOT_AN_ID_AFTER.includes(after[0] ?? "") || /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw);
    const idCue = before.some((b) => ID_WORDS.has(b));
    const cued = idCue || before.some((b) => b === "number" || b === "numero" || b === "zip");
    let kind: Kind | null = null;
    if (!money || cued) {
      if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) kind = "CARD";
      else if (/^\d{3}-\d{2}-\d{4}$/.test(raw)) kind = "ID";
      else if (digits.length === 7 || digits.length === 10 || (digits.length === 11 && digits[0] === "1")) kind = idCue ? "ID" : "PHONE";
      else if (digits.length >= 7) kind = "ID";
      else if (digits.length >= 5 && cued) kind = before.includes("zip") ? "ADDRESS" : "ID";
    }
    if (kind) {
      if (w.f[s - 1] === "(") s--; // "(480) 555-0142": the area code's brackets go too
      w.claim(s, e, kind);
    }
    i = j + 1;
  }
}

// IDs that mix letters and digits: "W123456789", "XJH-445-2290"
const ALNUM_ID = /(?<![\p{L}\p{N}])(?=[a-z0-9-]*\d)(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*(?![\p{L}\p{N}])/gu;
const UNIT = /^\d+(?:mg|ml|mm|cm|kg|lbs?|am|pm|st|nd|rd|th|s|k|x|hrs?|min)$/;

export function alnumIdRules(w: Work) {
  for (const m of w.f.matchAll(ALNUM_ID)) {
    const v = m[0].replace(/-/g, "");
    if (v.length < 6 || (v.match(/\d/g) ?? []).length < 3 || UNIT.test(v)) continue;
    w.claim(m.index!, m.index! + m[0].length, "ID");
  }
}

// After a cue ("member ID", "date of birth", "my number is"), the run of
// numbers, number words and single letters that follows, however it's said.
const CUES: { re: RegExp; kind: Kind }[] = [
  { re: /\b(?:member|subscriber|policy|group|account|license|medicaid|medicare|card|id|insurance)\s+(?:id|number|no|#)\b|\bsocial(?:\s+security)?(?:\s+number)?\b|\bssn\b|\bnumero\s+de\s+(?:miembro|poliza|grupo|seguro|cuenta|tarjeta)\b|\bseguro\s+social\b/g, kind: "ID" },
  { re: /\b(?:date\s+of\s+birth|birth\s?date|birthday|dob|born(?:\s+(?:on|in))?|fecha\s+de\s+nacimiento|naci\s+el|nacio\s+el|cumpleanos)\b/g, kind: "DATE" },
  { re: /\b(?:phone\s+number|my\s+number|cell(?:\s+(?:phone|number))?|call\s+me(?:\s+back)?\s+at|reach\s+me\s+at|best\s+number|call\s?back\s+number|numero\s+de\s+telefono|mi\s+numero|celular|telefono)\b/g, kind: "PHONE" },
];
const FILLER = new Set(["is", "it's", "its", "it", "um", "uh", "es", "number", "numero", "the", "my", "would", "be", "should", "that's", "at", "es:", ":", "#", "-"]);
const RUN_WORDS = new Set([...Object.keys(DIGIT_WORDS), ...NUMBER_WORDS, "double", "triple", "dash", "hyphen", "slash", "and"]);
const DOB_WORDS = new Set([...MONTHS, ...MONTH_ABBR, ...ORDINAL_WORDS.flatMap((o) => o.split(" ")), "of", "de", "del"]);

/** From token k: skip fillers, then claim the run of numbers, number words and
 *  single letters (plus month and ordinal words for dates) that follows. */
function claimRun(w: Work, toks: Tok[], k: number, kind: Kind, fillers: Set<string>, maxFillers: number): boolean {
  for (let skipped = 0; k < toks.length && skipped < maxFillers && fillers.has(toks[k].t); skipped++) k++;
  const run: Tok[] = [];
  for (; k < toks.length; k++) {
    const t = toks[k].t;
    const prev = run[run.length - 1];
    if (prev) {
      const gap = w.f.slice(prev.e, toks[k].s);
      if (gap.length > 3 || !/^[\s,.\-()/]*$/.test(gap)) break;
    }
    const ordinal = /^(?:st|nd|rd|th)$/.test(t) && prev && /^\d+$/.test(prev.t) && prev.e === toks[k].s; // "3rd"
    const ok = /^\d+$/.test(t) || RUN_WORDS.has(t) || /^[a-z]$/.test(t) || (/\d/.test(t) && /^[a-z0-9]+$/.test(t)) || (kind === "DATE" && (DOB_WORDS.has(t) || ordinal));
    if (!ok) break;
    if (t === "and" && kind !== "PHONE") break;
    run.push(toks[k]);
  }
  while (run.length && ["and", "dash", "of", "de", "del"].includes(run[run.length - 1].t)) run.pop();
  if (!run.length) return false;
  const text = w.f.slice(run[0].s, run[run.length - 1].e);
  if (run.length < 2 && !(text.length >= 4 && /\d/.test(text))) return false;
  return w.claim(run[0].s, run[run.length - 1].e, kind);
}

export function cueRules(w: Work) {
  const toks = tokens(w.f);
  for (const { re, kind } of CUES) {
    for (const m of w.f.matchAll(re)) {
      const cueEnd = m.index! + m[0].length;
      const k = toks.findIndex((t) => t.s >= cueEnd);
      if (k >= 0) claimRun(w, toks, k, kind, FILLER, 3);
    }
  }
}

// ---- answers in the next turn ("And your birthday?" / "July fourth, nineteen seventy") ----

/** What a turn ends by asking for, if anything. Most specific first. */
const ASKS: { re: RegExp; kind: Kind | "NAME" }[] = [
  { re: /(?:member|subscriber|policy|group|insurance|id)\s+(?:id|number|#)|social(?:\s+security)?(?:\s+number)?|last\s+four|ssn|numero\s+de\s+(?:miembro|poliza|seguro)/, kind: "ID" },
  { re: /date\s+of\s+birth|birth\s?date|birthday|dob|born|fecha\s+de\s+nacimiento|cumpleanos/, kind: "DATE" },
  { re: /e-?mail(?:\s+address)?|correo(?:\s+electronico)?/, kind: "EMAIL" },
  { re: /phone(?:\s+number)?|number|cell(?:\s+(?:phone|number))?|reach\s+you|call\s+you\s+back(?:\s+at)?|telefono|numero/, kind: "PHONE" },
  { re: /your\s+name|who\s+am\s+i\s+speaking\s+(?:with|to)|who\s+do\s+i\s+have|first\s+name|last\s+name|spell\s+(?:that|it)|su\s+nombre|tu\s+nombre/, kind: "NAME" },
];
export function trailingAsk(folded: string): Kind | "NAME" | null {
  const tail = folded.replace(/[\s?.!,]+$/, "").slice(-80);
  for (const { re, kind } of ASKS) if (new RegExp(`(?:${re.source})$`).test(tail)) return kind;
  return null;
}

const ANSWER_FILLER = new Set(["sure", "yes", "yeah", "yep", "ok", "okay", "um", "uh", "its", "it's", "it", "is", "my", "that's", "thats", "si", "claro", "es", "el", "la", "so", "oh", "well", "the", "of", "course"]);

/** Claims the answer at the start of `next` to what `prev` asked for (numbers, dates, IDs, emails). */
export function answerRules(prevFolded: string, next: Work) {
  const kind = trailingAsk(prevFolded);
  if (!kind || kind === "NAME") return;
  if (kind === "EMAIL") {
    // Read the unblanked text: part of the address may already be claimed
    // ("two at gmail dot com"); claimMerge joins the rest to it.
    const toks = tokens(next.folded);
    let k = 0;
    for (let skipped = 0; k < toks.length && skipped < 5 && ANSWER_FILLER.has(toks[k].t); skipped++) k++;
    if (k >= toks.length) return;
    const from = toks[k].s;
    const rest = next.folded.slice(from, from + 120);
    const end = rest.match(DOMAIN_END);
    if (end && /(?:\s(?:at|arroba)\s|@)/.test(rest.slice(0, end.index! + 1))) next.claimMerge(from, from + end.index! + end[0].length, "EMAIL");
    return;
  }
  claimRun(next, tokens(next.f), 0, kind, ANSWER_FILLER, 5);
}

/** A name given in answer to "your name?" (properly-cased transcripts only). */
export function nameAnswerRules(prevFolded: string, next: Work, caseAware: boolean) {
  if (!caseAware || trailingAsk(prevFolded) !== "NAME") return;
  const toks = tokens(next.f);
  let k = 0;
  for (let skipped = 0; k < toks.length && skipped < 5 && ANSWER_FILLER.has(toks[k].t); skipped++) k++;
  if (k >= toks.length) return;
  CAP_WORDS.lastIndex = toks[k].s;
  const m = CAP_WORDS.exec(next.o);
  if (!m) return;
  let len = 0;
  for (const word of m[0].split(/\s+/)) {
    if (NOT_A_NAME.has(fold(word).replace(/'s$/, ""))) break;
    len += (len ? 1 : 0) + word.length;
  }
  if (len) next.claim(toks[k].s, toks[k].s + len, "PERSON");
}

// ---- names said in the call (beyond the caller's, which the details give us) ----

/** Spelled-out letters ("M-A-R-I-A", "M as in Mary, A as in apple..."). */
// (a letter right after an apostrophe is a contraction, "that's", not a spelling)
const SPELLED = /(?<![\p{L}\p{N}'’])(?:[a-z](?:[\s.,]+|-)){2,}[a-z](?![\p{L}\p{N}])/gu;
const AS_IN = /(?<![\p{L}\p{N}'’])[a-z]\s+as\s+in\s+[a-z]+(?:[\s,]+(?:and\s+)?[a-z]\s+as\s+in\s+[a-z]+)*/gu;

export function spelledRules(w: Work, callerParts: string[]) {
  const kindFor = (letters: string) => (callerParts.includes(letters) ? "CALLER" : "PERSON");
  for (const m of w.f.matchAll(AS_IN)) {
    const letters = [...m[0].matchAll(/(?<![\p{L}\p{N}])([a-z])\s+as\s+in/gu)].map((x) => x[1]).join("");
    w.claim(m.index!, m.index! + m[0].length, kindFor(letters));
  }
  for (const m of w.f.matchAll(SPELLED)) {
    const letters = m[0].replace(/[^a-z]/g, "");
    w.claim(m.index!, m.index! + m[0].length, kindFor(letters));
  }
}

const INTRO_STRONG = /\b(?:my\s+name\s+is|my\s+name's|me\s+llamo|mi\s+nombre\s+es)\s+/g;
const INTRO_WEAK = /\b(?:this\s+is|i\s+am|i'm|soy|habla|name\s+is)\s+/g;
const TITLE = /\b(?:mr|mrs|ms|miss|mister|senor|senora|senorita|sr|sra|srta)\.?\s+/g;
const CAP_WORDS = /\p{Lu}[\p{L}'-]+(?:\s+\p{Lu}[\p{L}'-]+){0,2}/uy;

/** Names after "my name is", "this is", "Mrs."... (the detector finds the rest). */
export function introRules(w: Work, caseAware: boolean) {
  const take = (from: number) => {
    if (caseAware) {
      CAP_WORDS.lastIndex = from;
      const m = CAP_WORDS.exec(w.o);
      if (!m) return;
      // stop at the first word that isn't a name ("This is Sam Tuesday")
      const words = m[0].split(/\s+/);
      let len = 0;
      for (const word of words) {
        if (NOT_A_NAME.has(fold(word).replace(/'s$/, ""))) break;
        len += (len ? 1 : 0) + word.length;
      }
      if (len) w.claim(from, from + len, "PERSON");
    } else {
      const m = /^[a-z][a-z'-]+/.exec(w.f.slice(from));
      if (m && !NOT_A_NAME.has(m[0])) w.claim(from, from + m[0].length, "PERSON");
    }
  };
  for (const m of w.f.matchAll(INTRO_STRONG)) take(m.index! + m[0].length);
  for (const m of w.f.matchAll(TITLE)) take(m.index! + m[0].length);
  if (caseAware) for (const m of w.f.matchAll(INTRO_WEAK)) take(m.index! + m[0].length);
}

/** The parts of a name worth matching on their own (2+ letters, not a title). */
export function nameParts(name: string): string[] {
  return wordsOf(name).filter((p) => p.length >= 2 && !["mr", "mrs", "ms", "dr", "jr", "sr", "ii", "iii", "iv", "md", "dds", "dmd"].includes(p));
}
