// Call intake: POST /v1/calls, POST /v1/uploads, POST /hooks/{source}/{customerId}.
//
// To build (docs/ARCHITECTURE.md, "One call, start to finish"):
//  - Authenticate: a per-customer API key (stored hashed) for /v1/*, or the
//    source's per-customer secret for /hooks/* (GHL, CallRail).
//  - Refuse customers with no BAA on file (settings.baaSignedAt) or turned off.
//  - Deduplicate on SRC#<source>#<externalId> (conditional put, 90-day expiry).
//  - Write the raw call (transcript JSON, or the recording) to the inbox in the
//    audio bucket (1-day expiry), then either start Amazon Transcribe (recording)
//    or enqueue { customerId, callId, inboxKey }. Queue messages never carry call content.
//  - /v1/uploads returns a presigned S3 PUT (5 minutes) for a recording.
//  - Log ids and statuses only.
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { notBuilt } from "./shared";

export async function handler(_event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  return notBuilt("Call intake");
}
