// The viewer API: GET /v1/calls, GET /v1/calls/{id}, POST /v1/calls/{id}/assign.
//
// To build:
//  - Verify SetMo's pass (ES256 JWT; public key in SSM): iss "setmo", aud
//    "realcalls", exp <= 10 minutes, mfa true. Managers see their offices'
//    calls; staff only their own.
//  - Log every view and assignment to the audit table (kept 6 years).
//  - Within the keep window and when the customer allows names on screen:
//    decrypt the key (KMS) and return the transcript and notes with real values
//    filled in (unmaskTurns / unmaskText). After the window: anonymizeText.
//  - Responses are no-store. Nothing unmasked is ever written anywhere.
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { notBuilt } from "./shared";

export async function handler(_event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  return notBuilt("The real-call viewer");
}
