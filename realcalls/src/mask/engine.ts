// Masks a call transcript before any AI model reads it. Order:
//   1. what the call details tell us (the caller's name, number, email)
//   2. patterns (emails, dates, addresses, numbers, IDs, cued runs)
//   3. the practice's own people and names are set aside, never masked
//   4. names said in the call (spelled out, "my name is", "Mrs. ...")
//   5. the PII detector (Amazon Comprehend in the box), merged with the above
// Each detail becomes a steady label ([CALLER], [PHONE_1]...). The key that
// maps labels back to the real text is returned separately, to be stored
// encrypted. If the detector fails, this throws: no grading without it.

import type { Turn, Kind, MaskOptions, MaskResult, MaskKey, CallerDetails, KeepList } from "./types";
import { fold, labelRe, neutralizeLabels, phraseRe, wordsOf, TIME_WORDS, DIGIT_WORDS, WEEKDAYS } from "./text";
import {
  Work, claimPhrase, keepPhrase, claimLiteral, emailRules, dateRules, addressRules, cueRules, numberRules,
  alnumIdRules, spelledRules, introRules, nameParts, digitsOf, answerRules, nameAnswerRules, PRECEDENCE,
} from "./rules";
export { PRECEDENCE };


/** Comprehend's entity types. Anything not listed (SSN, DRIVER_ID, PASSPORT_NUMBER,
 *  BANK_ACCOUNT_NUMBER, PIN, USERNAME, PASSWORD...) is masked as an ID. Ages and
 *  web addresses stay. */
const DETECTOR_KIND: Record<string, Kind | null> = {
  NAME: "PERSON",
  ADDRESS: "ADDRESS",
  PHONE: "PHONE",
  EMAIL: "EMAIL",
  DATE_TIME: "DATE",
  CREDIT_DEBIT_NUMBER: "CARD",
  CREDIT_DEBIT_CVV: "CARD",
  CREDIT_DEBIT_EXPIRY: "CARD",
  AGE: null,
  URL: null,
};

const GENERIC_PRACTICE_WORDS = new Set(["dental", "dentistry", "family", "center", "centre", "group", "clinic", "care", "office", "practice", "and", "pc", "pllc", "llc", "dds", "dmd", "pa"]);

type CallerInfo = { full: string | null; first: string | null; parts: string[]; phrases: { text: string; single: boolean }[] };

function callerInfo(c?: CallerDetails): CallerInfo {
  const first = c?.firstName?.trim() || "";
  const last = c?.lastName?.trim() || "";
  const full = (c?.name?.trim() || [first, last].filter(Boolean).join(" ")).trim();
  const parts = [...new Set([...nameParts(full), ...nameParts(first), ...nameParts(last)])];
  const phrases: { text: string; single: boolean }[] = [];
  if (wordsOf(full).length > 1) phrases.push({ text: full, single: false });
  if (first && last) {
    phrases.push({ text: `${first} ${last}`, single: false });
    phrases.push({ text: `${last} ${first}`, single: false });
  }
  for (const p of parts) phrases.push({ text: p, single: true });
  phrases.sort((a, b) => b.text.length - a.text.length); // "Maria Gonzalez" is one detail, not two
  const firstName = first || full.split(/\s+/)[0] || "";
  return { full: full || null, first: firstName || null, parts, phrases };
}

function keepPhrases(k?: KeepList): string[] {
  const out = new Set<string>();
  const add = (s?: string | null) => {
    const t = (s ?? "").trim();
    if (wordsOf(t).join("").length >= 2) out.add(t);
  };
  for (const s of k?.staff ?? []) {
    add(s);
    add(nameParts(s)[0]); // staff introduce themselves by first name
  }
  for (const p of k?.practice ?? []) {
    add(p);
    let words = p.trim().split(/\s+/);
    const of = words.findIndex((x, i) => i > 0 && /^(of|at|in)$/i.test(x));
    if (of > 0) {
      words = words.slice(0, of);
      add(words.join(" "));
    }
    while (words.length > 1 && GENERIC_PRACTICE_WORDS.has(fold(words[words.length - 1]).replace(/[^a-z]/g, ""))) {
      words = words.slice(0, -1);
      add(words.join(" "));
    }
  }
  for (const d of k?.doctors ?? []) {
    const parts = nameParts(d);
    if (!parts.length) continue;
    const last = parts[parts.length - 1];
    for (const v of [parts.join(" "), last, `dr ${last}`, `doctor ${last}`, `dr ${parts.join(" ")}`, `doctor ${parts.join(" ")}`]) add(v);
  }
  for (const o of k?.other ?? []) add(o);
  return [...out].sort((a, b) => b.length - a.length);
}

/** True when a detected date-and-time is only a weekday or time ("Tuesday at 3"). */
export function isTimeOnly(text: string): boolean {
  return timeOnly(fold(text));
}
function timeOnly(folded: string): boolean {
  const toks = folded.split(/[^\p{L}\p{N}:]+/u).filter(Boolean);
  return toks.length > 0 && toks.every((t) => TIME_WORDS.has(t) || /^\d{1,2}(?::\d{2})?(?:am|pm)?$/.test(t));
}

const WEEKDAY_SET = new Set(WEEKDAYS);
const WEEKDAY_LEAD = new Set([...WEEKDAYS, "on", "this", "next", "coming", "last", "el", "este", "esta", "proximo", "proxima"]);
/** Keeps a detected date's weekday readable: Comprehend's "Friday the 13th" masks
 *  only "the 13th" (found on the first live run of the role-play calls). Only
 *  weekday words come off the edges, never numbers or number words, so a day of
 *  the month is never left showing. */
function trimWeekdays(folded: string, s: number, e: number): [number, number] {
  const toks = [...folded.slice(s, e).matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ a: s + m.index!, b: s + m.index! + m[0].length, t: m[0] }));
  let i = 0;
  let j = toks.length - 1;
  while (i <= j && WEEKDAY_LEAD.has(toks[i].t)) i++;
  while (j >= i && WEEKDAY_SET.has(toks[j].t)) j--;
  return i > j ? [s, s] : [toks[i].a, toks[j].b];
}

/** The parts of [s, e) not covered by any kept stretch (each 2+ letters/digits). */
function subtract(s: number, e: number, kept: { start: number; end: number }[], text: string): [number, number][] {
  let pieces: [number, number][] = [[s, e]];
  for (const k of kept) {
    pieces = pieces.flatMap(([a, b]): [number, number][] => {
      if (k.end <= a || k.start >= b) return [[a, b]];
      return [[a, Math.max(a, k.start)], [Math.min(b, k.end), b]].filter(([x, y]) => y > x) as [number, number][];
    });
  }
  return pieces.filter(([a, b]) => (text.slice(a, b).match(/[\p{L}\p{N}]/gu) ?? []).length >= 2);
}

/** A name learned in the call counts everywhere in it ("I'm Linda Park" … "Thanks, Linda"). */
function propagateNames(works: Work[], caseAware: boolean) {
  const learned = new Set<string>();
  for (const w of works) for (const s of w.spans) if (s.kind === "PERSON") for (const p of nameParts(w.orig.slice(s.start, s.end))) learned.add(p);
  for (const w of works) for (const p of learned) claimPhrase(w, p, "PERSON", caseAware);
}

async function applyDetector(works: Work[], texts: string[], opts: MaskOptions) {
  const joined = texts.join("\n");
  const found = await opts.detector!.detect(joined, opts.language ?? "en");
  const minScore = opts.minScore ?? 0.6;
  const offsets: number[] = [];
  let at = 0;
  for (const t of texts) {
    offsets.push(at);
    at += t.length + 1;
  }
  for (const ent of found) {
    if (!(ent.score >= minScore)) continue;
    const kind = ent.type in DETECTOR_KIND ? DETECTOR_KIND[ent.type] : "ID";
    if (!kind) continue;
    works.forEach((w, i) => {
      const ts = offsets[i];
      let s = Math.max(ent.start, ts) - ts;
      let e = Math.min(ent.end, ts + texts[i].length) - ts;
      if (e <= s) return;
      if (kind === "DATE") {
        if (timeOnly(w.folded.slice(s, e))) return;
        [s, e] = trimWeekdays(w.folded, s, e);
        if (e <= s) return;
      }
      for (const [a, b] of subtract(s, e, w.kept, w.orig)) w.claimMerge(a, b, kind);
    });
  }
}

/** A value's identity for reusing labels: the same number said twice gets one label. */
export function normFor(kind: Kind, original: string): string {
  const f = fold(original);
  switch (kind) {
    case "PHONE": {
      const d = digitsOf(f);
      return d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
    }
    case "CARD":
      return digitsOf(f);
    case "ID":
      return [...f.matchAll(/\d+|[a-z]+/g)].map((m) => DIGIT_WORDS[m[0]] ?? m[0]).join("");
    case "EMAIL":
      return f
        .replace(/\s+(?:dot|punto)\s+/g, ".")
        .replace(/\s+(?:at|arroba)\s+/g, "@")
        .replace(/\s+underscore\s+/g, "_")
        .replace(/\s+(?:dash|guion)\s+/g, "-")
        .replace(/\s+/g, "");
    default:
      return f.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }
}

/** Hands out labels: one per distinct value and kind, numbered in order of first appearance. */
class Labeler {
  readonly labels: MaskKey["labels"] = {};
  private byNorm = new Map<string, string>();
  private counters: Partial<Record<Kind, number>> = {};

  constructor(private caller: CallerInfo, existing?: MaskKey) {
    if (!existing) return;
    for (const [label, v] of Object.entries(existing.labels)) {
      this.labels[label] = v;
      if (v.kind === "CALLER") continue;
      this.byNorm.set(`${v.kind}|${normFor(v.kind, v.value)}`, label);
      const n = Number(label.match(/_(\d+)\]$/)?.[1] ?? 0);
      this.counters[v.kind] = Math.max(this.counters[v.kind] ?? 0, n);
    }
  }

  labelFor(kind: Kind, original: string): string {
    if (kind === "CALLER") {
      if (!this.labels["[CALLER]"]) this.labels["[CALLER]"] = { kind, value: this.caller.first ?? original };
      return "[CALLER]";
    }
    const n = normFor(kind, original);
    let label = this.byNorm.get(`${kind}|${n}`) ?? this.reuse(kind, n);
    if (!label) {
      const next = (this.counters[kind] ?? 0) + 1;
      this.counters[kind] = next;
      label = `[${kind}_${next}]`;
      this.labels[label] = { kind, value: original };
    }
    this.byNorm.set(`${kind}|${n}`, label);
    return label;
  }

  /** "Carlos" after "Carlos Ruiz" is the same person; 555-0142 after (480) 555-0142 the same phone. */
  private reuse(kind: Kind, n: string): string | undefined {
    for (const [key, label] of this.byNorm) {
      const [k, other] = [key.slice(0, key.indexOf("|")), key.slice(key.indexOf("|") + 1)];
      if (k !== kind) continue;
      if (kind === "PERSON" && !n.includes(" ")) {
        const words = other.split(" ");
        if (words.length > 1 && (words[0] === n || words[words.length - 1] === n)) return label;
      }
      if (kind === "PHONE" && n.length >= 7 && other.length >= 7 && (other.endsWith(n) || n.endsWith(other))) return label;
    }
    return undefined;
  }
}

export async function maskCall(turns: Turn[], opts: MaskOptions = {}): Promise<MaskResult> {
  const texts = turns.map((t) => neutralizeLabels((t.text ?? "").normalize("NFC")));
  const all = texts.join("\n");
  const caseAware = /\p{Lu}/u.test(all) && /\p{Ll}/u.test(all);
  const works = texts.map((t) => new Work(t));
  const caller = callerInfo(opts.caller);

  // 1. what the call details tell us
  for (const w of works) {
    for (const p of caller.phrases) claimPhrase(w, p.text, "CALLER", caseAware && p.single);
    if (opts.caller?.email) claimLiteral(w, opts.caller.email, "EMAIL");
    for (const k of opts.known ?? []) {
      if (wordsOf(k.value).length && /[\p{L}]/u.test(k.value) && k.kind !== "EMAIL" && k.kind !== "ID") {
        claimPhrase(w, k.value, k.kind);
        if (k.kind === "PERSON" || k.kind === "CALLER") for (const p of nameParts(k.value)) claimPhrase(w, p, k.kind, caseAware);
      } else claimLiteral(w, k.value, k.kind);
    }
  }
  // 2. patterns
  for (const w of works) {
    emailRules(w);
    dateRules(w, caseAware);
    addressRules(w);
    cueRules(w);
    numberRules(w);
    alnumIdRules(w);
  }
  // answers in the next turn ("And your birthday?" / "July fourth, nineteen seventy")
  works.forEach((w, i) => i > 0 && answerRules(works[i - 1].folded, w));
  // 3. the practice's own people and names
  const keep = keepPhrases(opts.keep);
  for (const w of works) for (const p of keep) keepPhrase(w, p);
  // 4. names said in the call
  works.forEach((w, i) => {
    spelledRules(w, caller.parts);
    introRules(w, caseAware);
    if (i > 0) nameAnswerRules(works[i - 1].folded, w, caseAware);
  });
  // 5. the detector (throws if it fails: the call waits and is retried, never graded unmasked)
  if (opts.detector) await applyDetector(works, texts, opts);
  // 6. every name found, masked everywhere it's said
  propagateNames(works, caseAware);

  // 7. labels
  const labeler = new Labeler(caller);
  const counts: Partial<Record<Kind, number>> = {};
  const originals: string[][] = [];
  const out = works.map((w, i) => {
    const spans = [...w.spans].sort((a, b) => a.start - b.start);
    let masked = "";
    let pos = 0;
    const orig: string[] = [];
    for (const s of spans) {
      const original = w.orig.slice(s.start, s.end);
      masked += w.orig.slice(pos, s.start) + labeler.labelFor(s.kind, original);
      pos = s.end;
      orig.push(original);
      counts[s.kind] = (counts[s.kind] ?? 0) + 1;
    }
    masked += w.orig.slice(pos);
    originals.push(orig);
    return { ...turns[i], text: masked };
  });
  return { turns: out, key: { version: 1, labels: labeler.labels, originals }, counts };
}

/** Where the labels sit in a masked text. */
function labelRanges(text: string): [number, number][] {
  return [...text.matchAll(labelRe())].map((m) => [m.index!, m.index! + m[0].length]);
}

/**
 * The grader found details the masking missed (it lists anything personal it
 * still sees). Masks them in place, keeping every existing label, and returns
 * how many it added, for the miss log (counts only, never the values).
 */
export function maskLeftovers(result: MaskResult, leftovers: { text: string; kind?: Kind }[]): { result: MaskResult; added: number } {
  const key: MaskKey = { version: 1, labels: { ...result.key.labels }, originals: result.key.originals.map((o) => [...o]) };
  const labeler = new Labeler({ full: null, first: null, parts: [], phrases: [] }, key);
  const counts = { ...result.counts };
  let added = 0;
  const turns = result.turns.map((t, i) => {
    let text = t.text;
    for (const lo of leftovers) {
      const value = lo.text?.trim();
      if (!value || wordsOf(value).join("").length < 2) continue;
      const re = phraseRe(value);
      if (!re) continue;
      const kind = lo.kind ?? "PERSON";
      const taken = labelRanges(text);
      const matches = [...fold(text).matchAll(re)].filter((m) => !taken.some(([a, b]) => m.index! < b && a < m.index! + m[0].length));
      for (const m of matches.reverse()) {
        const s = m.index!;
        const e = s + m[0].length;
        const original = text.slice(s, e);
        const label = labeler.labelFor(kind, original);
        const before = (text.slice(0, s).match(labelRe()) ?? []).length;
        key.originals[i] = key.originals[i] ?? [];
        key.originals[i].splice(before, 0, original);
        text = text.slice(0, s) + label + text.slice(e);
        counts[kind] = (counts[kind] ?? 0) + 1;
        added++;
      }
    }
    return { ...t, text };
  });
  Object.assign(key.labels, labeler.labels);
  return { result: { turns, key, counts }, added };
}

/** Replaces any real value from this call that appears in free text (the
 *  grader's notes) with its label, as a last check before anything is stored. */
export function scrubText(text: string, result: MaskResult): string {
  const pairs = new Map<string, string>();
  result.turns.forEach((t, i) => {
    const labels = t.text.match(labelRe()) ?? [];
    labels.forEach((label, k) => {
      const original = result.key.originals[i]?.[k];
      if (original && wordsOf(original).join("").length >= 2) pairs.set(original, label);
    });
  });
  let out = text;
  for (const [original, label] of [...pairs].sort((a, b) => b[0].length - a[0].length)) {
    const re = phraseRe(original);
    if (!re) continue;
    const f = fold(out);
    const hits = [...f.matchAll(re)].reverse();
    for (const m of hits) out = out.slice(0, m.index!) + label + out.slice(m.index! + m[0].length);
  }
  return out;
}
