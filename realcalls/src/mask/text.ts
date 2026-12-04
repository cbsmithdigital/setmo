// Text helpers for masking: a same-length folded copy for matching, word lists,
// and the label pattern.

/** A lowercase, accent-free copy of `s` with exactly the same length, so a match
 *  found in the copy maps straight back to the original ("José" → "jose"). */
export function fold(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const code = c.charCodeAt(0);
    if (code >= 0xd800 && code <= 0xdfff) {
      out += c; // half of a surrogate pair (emoji etc.): leave it
      continue;
    }
    const base = c.normalize("NFD")[0] ?? c;
    const low = base.toLowerCase();
    out += low.length === 1 ? low : base.length === 1 ? base : c;
  }
  return out;
}

/** A masked detail's label: [CALLER], [PERSON_1], [PHONE_2]... */
export const LABEL_SOURCE = String.raw`\[(?:CALLER|(?:PERSON|PHONE|EMAIL|DATE|ADDRESS|ID|CARD)_\d+)\]`;
export const labelRe = () => new RegExp(LABEL_SOURCE, "g");

/** A transcript that already contains something shaped like a label would
 *  confuse unmasking; such text becomes "(PHONE_1)". */
export function neutralizeLabels(s: string): string {
  return s.replace(labelRe(), (m) => `(${m.slice(1, -1)})`);
}

export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The words of a phrase, folded. */
export function wordsOf(s: string): string[] {
  return fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** A whole-word pattern for a phrase on folded text; words may be separated by
 *  spaces, dots, commas, hyphens or apostrophes ("dr. patel", "mary-jo"). */
export function phraseRe(phrase: string): RegExp | null {
  const words = wordsOf(phrase);
  if (!words.length) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.map(escapeRe).join("[\\s.,'-]+")}(?![\\p{L}\\p{N}])`, "gu");
}

// ---- word lists (English + Spanish) ----

export const WEEKDAYS = [
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "mon", "tue", "tues", "wed", "thu", "thur", "thurs", "fri", "sat", "sun",
  "lunes", "martes", "miercoles", "jueves", "viernes", "sabado", "domingo",
];

/** Full month names; abbreviations only count with a day number after them. */
export const MONTHS = [
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "setiembre", "octubre", "noviembre", "diciembre",
];
export const MONTH_ABBR = ["jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec"];

export const ORDINAL_WORDS = [
  "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth",
  "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth", "twentieth",
  "twenty first", "twenty second", "twenty third", "twenty fourth", "twenty fifth", "twenty sixth", "twenty seventh", "twenty eighth", "twenty ninth",
  "thirtieth", "thirty first",
  "primero",
];

/** Spanish day numbers as words, for "el tres de marzo". */
export const DAY_WORDS_ES = [
  "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce", "trece", "catorce", "quince",
  "dieciseis", "diecisiete", "dieciocho", "diecinueve", "veinte", "veintiuno", "veintidos", "veintitres", "veinticuatro",
  "veinticinco", "veintiseis", "veintisiete", "veintiocho", "veintinueve", "treinta", "treinta y uno",
];

/** Single digits said as words. */
export const DIGIT_WORDS: Record<string, string> = {
  zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  cero: "0", uno: "1", dos: "2", tres: "3", cuatro: "4", cinco: "5", seis: "6", siete: "7", ocho: "8", nueve: "9",
};

/** Number words longer than one digit (for spoken IDs and birthdays after a cue). */
export const NUMBER_WORDS = [
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
  "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand",
  "diez", "once", "doce", "trece", "catorce", "quince", "veinte", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa", "cien", "mil",
];

/** Words that make a number money, a count or a measure, not an ID. */
export const NOT_AN_ID_AFTER = [
  "dollar", "dollars", "buck", "bucks", "k", "grand", "thousand", "hundred", "percent", "cents",
  "dolares", "pesos", "mil", "por", "month", "months", "monthly", "year", "years", "week", "weeks", "day", "days",
  "mg", "ml", "mm", "minutes", "hours", "teeth", "tooth", "implants", "implant", "visits", "people",
];

export const STREET_SUFFIXES = [
  "street", "st", "avenue", "ave", "road", "rd", "boulevard", "blvd", "drive", "dr", "lane", "ln", "way", "court", "ct",
  "circle", "cir", "place", "pl", "parkway", "pkwy", "highway", "hwy", "trail", "trl", "terrace", "ter", "loop", "square", "sq",
];

export const US_STATES = [
  "al", "ak", "az", "ar", "ca", "co", "ct", "de", "fl", "ga", "hi", "id", "il", "in", "ia", "ks", "ky", "la", "me", "md",
  "ma", "mi", "mn", "ms", "mo", "mt", "ne", "nv", "nh", "nj", "nm", "ny", "nc", "nd", "oh", "ok", "or", "pa", "ri", "sc",
  "sd", "tn", "tx", "ut", "vt", "va", "wa", "wv", "wi", "wy", "dc",
];

/** Words that can follow "this is" / "I'm" with a capital letter without being a name. */
export const NOT_A_NAME = new Set([
  ...WEEKDAYS, ...MONTHS, "i", "ok", "okay", "yes", "yeah", "no", "hello", "hi", "hey", "sure", "great", "good", "perfect",
  "thanks", "thank", "sorry", "fine", "dr", "doctor", "mr", "mrs", "ms", "miss", "mister", "the", "a", "an", "just", "calling",
  "so", "well", "um", "uh", "oh", "it", "this", "that", "dental", "si", "bueno", "hola", "gracias",
]);

/** Time words: a date-and-time detail made only of these is left alone. */
export const TIME_WORDS = new Set([
  ...WEEKDAYS, "am", "pm", "a", "m", "p", "morning", "afternoon", "evening", "night", "noon", "midnight", "tonight", "today", "tomorrow",
  "yesterday", "next", "this", "last", "coming", "week", "weeks", "weekend", "month", "months", "year", "years", "day", "days", "at", "on",
  "in", "the", "an", "o", "clock", "oclock", "half", "quarter", "past", "to", "around", "about", "before", "after", "between", "and",
  "or", "early", "late", "later", "now", "hour", "hours", "minute", "minutes", "ish", "every", "other", "same", "time",
  "hoy", "manana", "tarde", "noche", "semana", "proxima", "proximo", "las", "la", "el", "de", "en", "y", "media", "hora", "horas",
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "fifteen", "thirty", "forty", "forty-five",
]);
