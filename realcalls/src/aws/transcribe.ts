// Recordings → transcripts with Amazon Transcribe (inside the box's account).
// The job reads the recording from the inbox and writes its JSON back there
// (KMS-encrypted); both are deleted once the call is queued, and the job record
// is deleted from Transcribe too. Speakers come back as spk_0 / spk_1; the
// pipeline maps them to staff and caller.
import { DeleteTranscriptionJobCommand, StartTranscriptionJobCommand, type MediaFormat } from "@aws-sdk/client-transcribe";
import type { Language, Turn } from "../mask/types";

type TranscribeLike = { send(command: StartTranscriptionJobCommand | DeleteTranscriptionJobCommand): Promise<unknown> };

// Ids are joined with "_", which never appears in them (SetMo's ids are UUIDs).
export const jobName = (customerId: string, callId: string) => `rc_${customerId}_${callId}`;
export function parseJobName(name: string): { customerId: string; callId: string } | null {
  const m = /^rc_([A-Za-z0-9-]+)_([A-Za-z0-9-]+)$/.exec(name);
  return m ? { customerId: m[1], callId: m[2] } : null;
}
export const recordingKey = (customerId: string, callId: string, ext: string) => `recordings/${customerId}/${callId}.${ext}`;
export function parseRecordingKey(key: string): { customerId: string; callId: string; ext: string } | null {
  const m = /^recordings\/([A-Za-z0-9-]+)\/([A-Za-z0-9-]+)\.([a-z0-9]+)$/.exec(key);
  return m ? { customerId: m[1], callId: m[2], ext: m[3] } : null;
}
export const transcriptKey = (customerId: string, callId: string) => `transcripts/${customerId}/${callId}.json`;

/** Recording types accepted for upload, and how Transcribe names them. */
export const AUDIO_TYPES: Record<string, { ext: string; format: MediaFormat }> = {
  "audio/mpeg": { ext: "mp3", format: "mp3" },
  "audio/mp3": { ext: "mp3", format: "mp3" },
  "audio/wav": { ext: "wav", format: "wav" },
  "audio/x-wav": { ext: "wav", format: "wav" },
  "audio/mp4": { ext: "m4a", format: "m4a" },
  "audio/m4a": { ext: "m4a", format: "m4a" },
  "audio/x-m4a": { ext: "m4a", format: "m4a" },
  "audio/ogg": { ext: "ogg", format: "ogg" },
  "audio/webm": { ext: "webm", format: "webm" },
  "audio/flac": { ext: "flac", format: "flac" },
};
const FORMAT_BY_EXT: Record<string, MediaFormat> = Object.fromEntries(Object.values(AUDIO_TYPES).map((t) => [t.ext, t.format]));

export function makeTranscriber(client: TranscribeLike, opts: { bucket: string; kmsKeyId?: string }) {
  return {
    /** Starts the job. Without a known language, Transcribe picks English or Spanish. */
    async start(p: { customerId: string; callId: string; key: string; language?: Language | null }) {
      const parsed = parseRecordingKey(p.key);
      if (!parsed) throw new Error("not a recording key");
      await client.send(
        new StartTranscriptionJobCommand({
          TranscriptionJobName: jobName(p.customerId, p.callId),
          Media: { MediaFileUri: `s3://${opts.bucket}/${p.key}` },
          MediaFormat: FORMAT_BY_EXT[parsed.ext],
          ...(p.language ? { LanguageCode: p.language === "es" ? "es-US" : "en-US" } : { IdentifyLanguage: true, LanguageOptions: ["en-US", "es-US"] }),
          OutputBucketName: opts.bucket,
          OutputKey: transcriptKey(p.customerId, p.callId),
          ...(opts.kmsKeyId ? { OutputEncryptionKMSKeyId: opts.kmsKeyId } : {}),
          Settings: { ShowSpeakerLabels: true, MaxSpeakerLabels: 2 },
        }),
      );
    },
    /** Deletes the job's record from Transcribe (its output is already ours to delete). */
    async remove(customerId: string, callId: string) {
      await client.send(new DeleteTranscriptionJobCommand({ TranscriptionJobName: jobName(customerId, callId) }));
    },
  };
}
export type Transcriber = ReturnType<typeof makeTranscriber>;

type TranscribeItem = { type?: string; start_time?: string; end_time?: string; speaker_label?: string; alternatives?: { content?: string }[] };
type TranscribeOutput = {
  results?: {
    language_code?: string;
    items?: TranscribeItem[];
    audio_segments?: { transcript?: string; start_time?: string; end_time?: string; speaker_label?: string }[];
  };
};

/** Turns from Transcribe's JSON: consecutive speech by one speaker is one turn. */
export function parseTranscribeOutput(out: TranscribeOutput): { turns: Turn[]; language: Language | null } {
  const r = out.results ?? {};
  const language = r.language_code?.startsWith("es") ? "es" : r.language_code?.startsWith("en") ? "en" : null;
  const turns: Turn[] = [];
  const push = (speaker: string, text: string, start?: number, end?: number) => {
    const last = turns[turns.length - 1];
    if (last && last.speaker === speaker) {
      last.text = `${last.text} ${text}`.trim();
      if (end != null) last.end = end;
    } else if (text.trim()) {
      turns.push({ speaker, text: text.trim(), ...(start != null ? { start } : {}), ...(end != null ? { end } : {}) });
    }
  };
  const num = (s?: string) => (s == null || s === "" ? undefined : Number(s));

  if (r.audio_segments?.length && r.audio_segments.every((s) => s.speaker_label)) {
    for (const s of r.audio_segments) push(s.speaker_label!, s.transcript ?? "", num(s.start_time), num(s.end_time));
    return { turns, language };
  }
  // Item by item: punctuation sticks to the word before it and keeps its speaker.
  let speaker = "spk_0";
  for (const it of r.items ?? []) {
    const word = it.alternatives?.[0]?.content ?? "";
    if (it.type === "punctuation") {
      const last = turns[turns.length - 1];
      if (last) last.text += word;
      continue;
    }
    speaker = it.speaker_label ?? speaker;
    push(speaker, word, num(it.start_time), num(it.end_time));
  }
  return { turns, language };
}
