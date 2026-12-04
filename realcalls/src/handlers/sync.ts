// SetMo → box: PUT /v1/sync/customers/{id} (settings) and .../roster (staff).
//
// To build: verify the HMAC signature (shared secret in Secrets Manager) and a
// timestamp within 5 minutes; validate with zod; write CUST#<id>/SETTINGS and
// CUST#<id>/STAFF#<userId> items (replacing the roster). No patient data.
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { notBuilt } from "./shared";

export async function handler(_event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  return notBuilt("Settings sync");
}
