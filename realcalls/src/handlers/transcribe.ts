// Recordings, by EventBridge:
//  - S3 "Object Created" under recordings/ (an upload finished): start the
//    Transcribe job, in the call's language or letting Transcribe pick English
//    or Spanish.
//  - Transcribe "Job State Change": COMPLETED → turn the JSON into turns, write
//    the call to the inbox and queue it, then delete the recording, the raw
//    transcript, the pending details and the job record. FAILED → record the
//    call as failed (no retry loop on bad audio) and delete the same things.
// Errors throw, so Lambda retries the event and then sends it to the DLQ.
import type { EventBridgeEvent } from "aws-lambda";
import type { CallRecord } from "../pipeline/types";
import { inboxKey, pendingKey, type Inbox, type PendingRecording } from "../aws/inbox";
import type { Queue } from "../aws/queue";
import { parseJobName, parseRecordingKey, parseTranscribeOutput, transcriptKey, type Transcriber } from "../aws/transcribe";
import { estimateSeconds } from "./intake";
import { awsDeps } from "../aws/deps";
import { log } from "./shared";

export type TranscribeDeps = {
  inbox: Pick<Inbox, "getJson" | "put" | "delete">;
  queue: Pick<Queue, "send">;
  transcriber: Transcriber;
  store: { save(record: CallRecord): Promise<void> };
};

type S3Detail = { bucket?: { name?: string }; object?: { key?: string } };
type JobDetail = { TranscriptionJobName?: string; TranscriptionJobStatus?: string };

export function makeTranscribeHandler(getDeps: () => TranscribeDeps) {
  return async (event: EventBridgeEvent<string, S3Detail & JobDetail>): Promise<void> => {
    const d = getDeps();

    if (event.source === "aws.s3") {
      const key = decodeURIComponent((event.detail.object?.key ?? "").replace(/\+/g, " "));
      const rec = parseRecordingKey(key);
      if (!rec) return;
      const pending = await d.inbox.getJson<PendingRecording>(pendingKey(rec.customerId, rec.callId));
      await d.transcriber.start({ customerId: rec.customerId, callId: rec.callId, key, language: pending.meta.language ?? null });
      log("info", "transcription started", { callId: rec.callId });
      return;
    }

    if (event.source === "aws.transcribe") {
      const ids = parseJobName(event.detail.TranscriptionJobName ?? "");
      if (!ids) return; // not one of ours
      const { customerId, callId } = ids;
      const pending = await d.inbox.getJson<PendingRecording>(pendingKey(customerId, callId));
      const cleanup = async () => {
        for (const key of [pending.recordingKey, transcriptKey(customerId, callId), pendingKey(customerId, callId)]) await d.inbox.delete(key);
        await d.transcriber.remove(customerId, callId);
      };

      if (event.detail.TranscriptionJobStatus === "COMPLETED") {
        const { turns, language } = parseTranscribeOutput(await d.inbox.getJson(transcriptKey(customerId, callId)));
        const meta = { ...pending.meta, language: pending.meta.language ?? language ?? "en", durationSeconds: pending.meta.durationSeconds || estimateSeconds(turns) };
        await d.inbox.put(inboxKey(customerId, callId), { meta, turns });
        await d.queue.send({ customerId, callId, inboxKey: inboxKey(customerId, callId) });
        await cleanup();
        log("info", "transcription done", { callId, turns: turns.length });
        return;
      }
      if (event.detail.TranscriptionJobStatus === "FAILED") {
        const m = pending.meta;
        await d.store.save({
          callId, customerId, officeId: m.officeId, source: m.source, externalId: m.externalId, receivedAt: m.receivedAt, startedAt: m.startedAt,
          durationSeconds: m.durationSeconds, direction: m.direction, status: "failed", reason: "transcription_failed",
          staff: { userId: null, firstName: null, how: "none" }, usage: [],
        });
        await cleanup();
        log("warn", "transcription failed", { callId });
      }
    }
  };
}

export const handler = makeTranscribeHandler(() => awsDeps());
