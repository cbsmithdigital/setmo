// Processes queued calls: SQS → src/pipeline/process.ts.
//
// To build: for each message { customerId, callId, inboxKey }: read the raw call
// from the inbox, load settings + roster (DynamoDB), run processCall with the
// Comprehend detector, the Bedrock model client and the DynamoDB store, then
// delete the inbox object. Throw on failure so SQS retries (4 tries, then the
// dead-letter queue and an alarm). Report partial batch failures. Log ids,
// statuses, counts and error classes only.
import type { SQSEvent } from "aws-lambda";

export async function handler(_event: SQSEvent): Promise<void> {
  throw new Error("call processor isn't built yet");
}
