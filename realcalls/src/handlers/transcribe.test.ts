// Recordings: Transcribe output parsing and the start/finish handler (stand-ins, made-up calls).
import { test } from "node:test";
import assert from "node:assert/strict";
import { StartTranscriptionJobCommand, DeleteTranscriptionJobCommand } from "@aws-sdk/client-transcribe";
import { makeTranscribeHandler, type TranscribeDeps } from "./transcribe";
import { makeTranscriber, parseTranscribeOutput, jobName, parseJobName } from "../aws/transcribe";
import type { PendingRecording, RawCall } from "../aws/inbox";
import type { CallRecord } from "../pipeline/types";

test("Transcribe's JSON becomes turns: by audio segment, or word by word with punctuation attached", () => {
  const seg = parseTranscribeOutput({
    results: {
      language_code: "en-US",
      audio_segments: [
        { transcript: "Thanks for calling, this is Sam.", start_time: "0.4", end_time: "2.1", speaker_label: "spk_0" },
        { transcript: "How can I help?", start_time: "2.2", end_time: "3.0", speaker_label: "spk_0" },
        { transcript: "Hi, I'm calling about implants.", start_time: "3.4", end_time: "5.2", speaker_label: "spk_1" },
      ],
    },
  });
  assert.equal(seg.language, "en");
  assert.deepEqual(seg.turns, [
    { speaker: "spk_0", text: "Thanks for calling, this is Sam. How can I help?", start: 0.4, end: 3 },
    { speaker: "spk_1", text: "Hi, I'm calling about implants.", start: 3.4, end: 5.2 },
  ]);
  const items = parseTranscribeOutput({
    results: {
      language_code: "es-US",
      items: [
        { type: "pronunciation", start_time: "0.1", end_time: "0.4", speaker_label: "spk_0", alternatives: [{ content: "Hola" }] },
        { type: "punctuation", alternatives: [{ content: "," }] },
        { type: "pronunciation", start_time: "0.5", end_time: "0.9", speaker_label: "spk_0", alternatives: [{ content: "buenos" }] },
        { type: "pronunciation", start_time: "1.0", end_time: "1.3", speaker_label: "spk_0", alternatives: [{ content: "días" }] },
        { type: "punctuation", alternatives: [{ content: "." }] },
        { type: "pronunciation", start_time: "1.8", end_time: "2.0", speaker_label: "spk_1", alternatives: [{ content: "Hola" }] },
      ],
    },
  });
  assert.equal(items.language, "es");
  assert.deepEqual(items.turns.map((t) => [t.speaker, t.text]), [["spk_0", "Hola, buenos días."], ["spk_1", "Hola"]]);
});

test("starting a job: the recording in, the JSON out to the inbox under our key, speakers on, English or Spanish", async () => {
  const sent: unknown[] = [];
  const t = makeTranscriber({ async send(c) { sent.push(c); return {}; } }, { bucket: "inbox-bkt", kmsKeyId: "arn:aws:kms:us-east-1:1:key/data" });
  await t.start({ customerId: "cust-1", callId: "call-9", key: "recordings/cust-1/call-9.mp3" });
  await t.start({ customerId: "cust-1", callId: "call-8", key: "recordings/cust-1/call-8.wav", language: "es" });
  const [auto, es] = sent as StartTranscriptionJobCommand[];
  assert.equal(auto.input.TranscriptionJobName, "rc_cust-1_call-9");
  assert.equal(auto.input.Media?.MediaFileUri, "s3://inbox-bkt/recordings/cust-1/call-9.mp3");
  assert.equal(auto.input.MediaFormat, "mp3");
  assert.equal(auto.input.OutputKey, "transcripts/cust-1/call-9.json");
  assert.equal(auto.input.OutputEncryptionKMSKeyId, "arn:aws:kms:us-east-1:1:key/data");
  assert.deepEqual(auto.input.Settings, { ShowSpeakerLabels: true, MaxSpeakerLabels: 2 });
  assert.equal(auto.input.IdentifyLanguage, true);
  assert.equal(es.input.LanguageCode, "es-US");
  assert.deepEqual(parseJobName(jobName("cust-1", "call-9")), { customerId: "cust-1", callId: "call-9" });
  assert.equal(parseJobName("someone-elses-job"), null);
});

function deps(over: Partial<{ status: string }> = {}) {
  const objects = new Map<string, unknown>();
  const pending: PendingRecording = {
    meta: { callId: "call-9", customerId: "cust-1", officeId: "off-1", source: "upload", externalId: "e9", receivedAt: "2026-12-04T15:00:00Z", startedAt: null, durationSeconds: 0, direction: "inbound" },
    recordingKey: "recordings/cust-1/call-9.mp3",
  };
  objects.set("pending/cust-1/call-9.json", pending);
  objects.set("transcripts/cust-1/call-9.json", { results: { language_code: "en-US", audio_segments: [{ transcript: "Thanks for calling.", start_time: "0", end_time: "1.5", speaker_label: "spk_0" }, { transcript: "Hi there.", start_time: "2", end_time: "64.2", speaker_label: "spk_1" }] } });
  const deleted: string[] = [];
  const queued: unknown[] = [];
  const saved: CallRecord[] = [];
  const jobs: unknown[] = [];
  const d: TranscribeDeps = {
    inbox: {
      async getJson<T>(key: string) { if (!objects.has(key)) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" }); return objects.get(key) as T; },
      async put(key: string, call: RawCall) { objects.set(key, call); },
      async delete(key: string) { deleted.push(key); objects.delete(key); },
    },
    queue: { async send(m) { queued.push(m); } },
    transcriber: makeTranscriber({ async send(c) { jobs.push(c); return {}; } }, { bucket: "inbox-bkt" }),
    store: { async save(r) { saved.push(r); } },
  };
  return { d, objects, deleted, queued, saved, jobs, status: over.status };
}

test("an upload finishing starts its job; a finished job queues the call and deletes the audio, raw transcript and job", async () => {
  const x = deps();
  const handler = makeTranscribeHandler(() => x.d);
  await handler({ source: "aws.s3", "detail-type": "Object Created", detail: { bucket: { name: "inbox-bkt" }, object: { key: "recordings/cust-1/call-9.mp3" } } } as never);
  assert.ok(x.jobs[0] instanceof StartTranscriptionJobCommand);
  await handler({ source: "aws.transcribe", "detail-type": "Transcribe Job State Change", detail: { TranscriptionJobName: "rc_cust-1_call-9", TranscriptionJobStatus: "COMPLETED" } } as never);
  const call = x.objects.get("calls/cust-1/call-9.json") as RawCall;
  assert.deepEqual(call.turns.map((t) => t.speaker), ["spk_0", "spk_1"]);
  assert.equal(call.meta.durationSeconds, 64); // from the transcript, since the uploader didn't say
  assert.equal(call.meta.language, "en");
  assert.deepEqual(x.queued, [{ customerId: "cust-1", callId: "call-9", inboxKey: "calls/cust-1/call-9.json" }]);
  assert.deepEqual(x.deleted.sort(), ["pending/cust-1/call-9.json", "recordings/cust-1/call-9.mp3", "transcripts/cust-1/call-9.json"]);
  assert.ok(x.jobs[1] instanceof DeleteTranscriptionJobCommand);
});

test("a failed job records the call as failed and deletes the recording; other jobs are ignored", async () => {
  const x = deps();
  const handler = makeTranscribeHandler(() => x.d);
  await handler({ source: "aws.transcribe", "detail-type": "Transcribe Job State Change", detail: { TranscriptionJobName: "rc_cust-1_call-9", TranscriptionJobStatus: "FAILED" } } as never);
  assert.equal(x.saved[0].status, "failed");
  assert.equal(x.saved[0].reason, "transcription_failed");
  assert.ok(x.deleted.includes("recordings/cust-1/call-9.mp3"));
  assert.equal(x.queued.length, 0);
  await handler({ source: "aws.transcribe", "detail-type": "Transcribe Job State Change", detail: { TranscriptionJobName: "another-teams-job", TranscriptionJobStatus: "COMPLETED" } } as never);
  assert.equal(x.saved.length, 1);
});
