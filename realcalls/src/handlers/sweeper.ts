// Daily: deletes what's past its keep window that TTL hasn't caught yet
// (transcripts, keys), empties stale inbox objects, and (later) polls sources
// for calls their webhooks missed (CallRail's post-call webhook isn't retried).
export async function handler(): Promise<void> {
  throw new Error("sweeper isn't built yet");
}
