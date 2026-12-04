// Daily. DynamoDB's TTL deletes transcripts and keys within about two days of
// their keep window, the viewer refuses anything past it in the meantime, and
// the inbox bucket expires objects after a day, so nothing needs sweeping yet.
// Later: polling sources for calls their webhooks missed (CallRail's post-call
// webhook isn't retried).
import { log } from "./shared";

export async function handler(): Promise<void> {
  log("info", "sweep: nothing to do (TTL and bucket expiry handle deletion)");
}
