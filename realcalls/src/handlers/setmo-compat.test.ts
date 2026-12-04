// SetMo ↔ box, checked with SetMo's own signing code (setmo/src/lib/realcalls-crypto.ts):
// what SetMo signs, the box accepts, and the other way round.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { signedHeaders, signViewerPass, verifySigned, newApiKey, sha256hex as setmoHash } from "../../../setmo/src/lib/realcalls-crypto";
import { signRequest, verifySignature, sha256hex } from "./shared";
import { makeViewer, type ViewerDeps } from "./viewer";
import type { CallRecord } from "../pipeline/types";

test("a sync request SetMo signs is accepted by the box; tampering or another secret isn't", () => {
  const now = Date.parse("2026-12-04T18:00:00Z");
  const body = JSON.stringify({ enabled: true });
  const path = "/v1/sync/customers/acct-1";
  const h = signedHeaders("shared-sync-secret", "PUT", path, body, now);
  assert.equal(verifySignature("shared-sync-secret", h, "PUT", path, body, now), true);
  assert.equal(verifySignature("shared-sync-secret", h, "PUT", path, body.replace("true", "false"), now), false);
  assert.equal(verifySignature("another-secret", h, "PUT", path, body, now), false);
});

test("numbers the box signs are accepted by SetMo", () => {
  const now = Date.parse("2026-12-04T18:00:00Z");
  const ts = String(Math.floor(now / 1000));
  const body = JSON.stringify({ customerId: "acct-1", staff: [] });
  const sig = signRequest("numbers-secret", ts, "POST", "/api/realcalls/numbers", body);
  assert.equal(verifySigned("numbers-secret", ts, sig, "POST", "/api/realcalls/numbers", body, now), true);
  assert.equal(verifySigned("numbers-secret", ts, sig, "POST", "/api/realcalls/numbers", body, now + 10 * 60_000), false); // too old
});

test("an API key SetMo makes is found by the box's hash lookup", () => {
  const k = newApiKey();
  assert.match(k.key, /^rck_live_/);
  assert.equal(sha256hex(k.key), k.hash);
  assert.equal(setmoHash(k.key), k.hash);
});

test("a viewer pass SetMo issues opens a call on the box", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const now = new Date("2026-12-04T18:00:00Z");
  const pass = signViewerPass({ sub: "u-boss", cust: "acct-1", role: "manager", offices: ["off-1"], mfa: true }, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), now.getTime());
  const record = { callId: "call-1", customerId: "acct-1", officeId: "off-1", staff: { userId: null, firstName: null, how: "none" }, status: "graded", usage: [] } as unknown as CallRecord;
  const deps: ViewerDeps = {
    store: {
      async getRecord() { return record; }, async getTranscript() { return null; }, async getKey() { return null; }, async getSettings() { return null; },
      async getRoster() { return []; }, async list() { return { items: [], cursor: null }; }, async assignStaff(r) { return r; }, async audit() {},
    },
    passKey: async () => publicKey.export({ type: "spki", format: "pem" }).toString(),
    now: () => now,
  };
  const ev = { httpMethod: "GET", resource: "/v1/calls/{id}", path: "/v1/calls/call-1", pathParameters: { id: "call-1" }, headers: { authorization: `Bearer ${pass}` }, queryStringParameters: null, body: null } as unknown as APIGatewayProxyEvent;
  assert.equal((await makeViewer(() => deps)(ev)).statusCode, 200);
  const later = { ...deps, now: () => new Date(now.getTime() + 11 * 60_000) }; // past the 10 minutes
  assert.equal((await makeViewer(() => later)(ev)).statusCode, 401);
});
