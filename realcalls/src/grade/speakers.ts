// Who's speaking. Two cases:
//  - a transcription service's labels (spk_0 / spk_1, A / B): mapped to staff
//    and caller by cues (the practice's name, "thank you for calling", "this is
//    Sam with...") or, failing that, by direction;
//  - no speakers at all (GHL's HIPAA accounts send one block of text): Claude
//    Haiku splits the MASKED text into turns. The split must keep every word and
//    label in order; if it doesn't, the call is graded as one block.
import { z } from "zod";
import type { MaskResult, Turn } from "../mask/types";
import { fold, labelRe } from "../mask/text";
import { MODELS, type ModelClient, type Usage } from "./model";

const ROLES = new Set(["staff", "caller"]);
const STAFF_CUE = /thank(?:s| you) for calling|this is [a-z]+ (?:with|from|at)\b|how (?:can|may) i (?:help|assist)|(?:office|practice|dental)[, ]+this is/;

export function assignRoles(turns: Turn[], opts: { direction: "inbound" | "outbound" | "unknown"; practiceNames: string[] }): Turn[] {
  const labels = [...new Set(turns.filter((t) => t.text.trim()).map((t) => t.speaker))];
  if (labels.length !== 2 || labels.every((l) => ROLES.has(l))) return turns;
  const practice = opts.practiceNames.map((p) => fold(p).trim()).filter((p) => p.length >= 4);
  const cue = (text: string) => {
    const f = fold(text);
    return STAFF_CUE.test(f) || practice.some((p) => f.includes(p));
  };
  const firstTurns = (label: string) => turns.filter((t) => t.speaker === label).slice(0, 4);
  const cued = labels.filter((l) => firstTurns(l).some((t) => cue(t.text)));
  const first = turns.find((t) => t.text.trim())!.speaker;
  // One clear cue wins; otherwise the practice answers incoming calls, and
  // the person called usually speaks first on outgoing ones.
  const staff = cued.length === 1 ? cued[0] : opts.direction === "outbound" ? labels.find((l) => l !== first)! : first;
  return turns.map((t) => ({ ...t, speaker: t.speaker === staff ? "staff" : "caller" }));
}

const SplitSchema = z.object({ turns: z.array(z.object({ speaker: z.enum(["staff", "caller"]), text: z.string() })) });

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export async function splitSpeakers(
  model: ModelClient,
  masked: MaskResult,
  opts: { practiceName?: string | null; direction: "inbound" | "outbound" | "unknown" },
): Promise<{ result: MaskResult; usage: Usage | null; split: boolean }> {
  const needed = masked.turns.some((t) => t.text.trim()) && masked.turns.every((t) => !ROLES.has(t.speaker));
  if (!needed) return { result: masked, usage: null, split: false };

  const text = masked.turns.map((t) => t.text).join("\n");
  const system = `You split a phone call transcript between a dental practice's STAFF member and a CALLER. The transcript has no speaker labels. Copy the text exactly, word for word and in order, including the labels in square brackets such as [CALLER] or [PHONE_1]. Only decide where each turn starts and who is speaking; never add, remove, fix or reword anything.`;
  const user = `Practice: ${opts.practiceName ?? "a dental practice"}. Direction: ${opts.direction}.\n\nTranscript:\n${text}`;
  const { data, usage } = await model.structured({ model: MODELS.triage, system, user, schema: SplitSchema, maxTokens: Math.min(16000, Math.ceil(text.length / 2.5) + 500) });

  // The split has to be the same text, label for label.
  if (!data.turns.length || norm(data.turns.map((t) => t.text).join(" ")) !== norm(text)) return { result: masked, usage, split: false };

  // Hand the key's originals out to the new turns in label order.
  const all = masked.key.originals.flat();
  let k = 0;
  const originals = data.turns.map((t) => {
    const n = (t.text.match(labelRe()) ?? []).length;
    const o = all.slice(k, k + n);
    k += n;
    return o;
  });
  if (k !== all.length) return { result: masked, usage, split: false };
  return { result: { ...masked, turns: data.turns.map((t) => ({ speaker: t.speaker, text: t.text })), key: { ...masked.key, originals } }, usage, split: true };
}
