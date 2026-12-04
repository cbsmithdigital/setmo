// Putting real values back. Only ever done on the screen of a signed-in viewer
// (managers, or the staff member on the call) within the keep window; the
// unmasked text is never stored.

import type { MaskKey, Turn } from "./types";
import { labelRe } from "./text";

/** The transcript exactly as it was said, from the masked turns and the key. */
export function unmaskTurns(turns: Turn[], key: MaskKey): Turn[] {
  return turns.map((t, i) => {
    const orig = key.originals[i] ?? [];
    let k = 0;
    return { ...t, text: t.text.replace(labelRe(), (m) => (k < orig.length ? orig[k++] : m)) };
  });
}

/** Free text written about the call (the grader's notes): each label becomes
 *  one real value ("Used [CALLER]'s name" → "Used Maria's name"). */
export function unmaskText(text: string, key: MaskKey): string {
  return text.replace(labelRe(), (m) => key.labels[m]?.value ?? m);
}

/** After the keep window: labels read as plain words, no real values needed. */
export function anonymizeText(text: string): string {
  return text.replace(labelRe(), (m) => {
    if (m === "[CALLER]") return "the caller";
    const kind = m.slice(1, m.lastIndexOf("_"));
    return ({ PERSON: "a family member", PHONE: "a phone number", EMAIL: "an email address", DATE: "a date", ADDRESS: "an address", ID: "an ID number", CARD: "a card number" } as Record<string, string>)[kind] ?? "a detail";
  });
}
