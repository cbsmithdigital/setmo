// EventBridge: an Amazon Transcribe job finished (COMPLETED or FAILED).
//
// To build: read the transcript (speaker-labeled) from the bucket, turn it into
// turns, write them to the inbox, delete the recording and the raw Transcribe
// output, then enqueue the call. A FAILED job marks the call failed (no retry
// loop on bad audio).
import type { EventBridgeEvent } from "aws-lambda";

export async function handler(_event: EventBridgeEvent<"Transcribe Job State Change", unknown>): Promise<void> {
  throw new Error("transcription follow-up isn't built yet");
}
