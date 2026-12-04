// Processes queued calls: SQS → src/pipeline/process.ts. For each message
// { customerId, callId, inboxKey }: read the raw call from the inbox, load
// settings + roster, run processCall, delete the inbox object. A failure is
// reported for that message only, so SQS retries it (4 tries, then the
// dead-letter queue and an alarm). Logs carry ids, statuses and error classes.
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { z } from "zod";
import { processCall } from "../pipeline/process";
import type { CallRecord, CallStore, CustomerSettings, StaffMember } from "../pipeline/types";
import type { PiiDetector } from "../mask/types";
import type { ModelClient } from "../grade/model";
import type { Inbox } from "../aws/inbox";
import { awsDeps } from "../aws/deps";
import { errorName, log } from "./shared";

const Message = z.object({ customerId: z.string().min(1), callId: z.string().min(1), inboxKey: z.string().min(1) });

export type ProcessorDeps = {
  store: CallStore & { getRecord(callId: string): Promise<CallRecord | null>; getSettings(customerId: string): Promise<CustomerSettings | null>; getRoster(customerId: string): Promise<StaffMember[]> };
  inbox: Pick<Inbox, "get" | "delete">;
  model: ModelClient;
  detector: PiiDetector;
};

/** No settings on file means no BAA on file: the pipeline rejects the call. */
const noSettings = (customerId: string): CustomerSettings => ({
  customerId, baaSignedAt: null, enabled: false, services: [], keepDays: 30, namesOnScreen: false, monthlyCap: 0,
  filters: { lines: [], newCallersOnly: false, minSeconds: 60 }, offices: [], practiceNames: [], doctorNames: [],
});

export function makeProcessor(getDeps: () => ProcessorDeps) {
  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const d = getDeps();
    const failures: { itemIdentifier: string }[] = [];
    for (const r of event.Records) {
      let callId: string | null = null;
      try {
        const msg = Message.parse(JSON.parse(r.body));
        callId = msg.callId;
        // SQS can deliver a message twice. A call that already has a record isn't
        // graded, counted or added to anyone's numbers again.
        if (await d.store.getRecord(msg.callId)) {
          await d.inbox.delete(msg.inboxKey).catch(() => undefined);
          log("info", "call already processed", { callId });
          continue;
        }
        const raw = await d.inbox.get(msg.inboxKey);
        const [settings, roster] = await Promise.all([d.store.getSettings(msg.customerId), d.store.getRoster(msg.customerId)]);
        const rec = await processCall({ meta: raw.meta, turns: raw.turns, settings: settings ?? noSettings(msg.customerId), roster }, { model: d.model, detector: d.detector, store: d.store });
        await d.inbox.delete(msg.inboxKey);
        log("info", "call processed", { callId, status: rec.status, reason: rec.reason ?? null, missesMasked: rec.missesMasked ?? 0 });
      } catch (e) {
        log("error", "call failed", { callId, error: errorName(e) });
        failures.push({ itemIdentifier: r.messageId });
      }
    }
    return { batchItemFailures: failures };
  };
}

// AWS clients are built on the first event (awsDeps is lazy), so tests that
// import this module with their own deps never touch AWS.
export const handler = makeProcessor(() => awsDeps());
