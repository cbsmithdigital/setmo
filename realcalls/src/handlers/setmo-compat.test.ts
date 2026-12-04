// SetMo ↔ box, checked with SetMo's own code: its signing (setmo/src/lib/realcalls-crypto.ts),
// so what SetMo signs the box accepts and the other way round; and its numbers
// reader (setmo/src/lib/realcalls-numbers.ts), so what the box sends SetMo stores.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { signedHeaders, signViewerPass, verifySigned, newApiKey, sha256hex as setmoHash, staffEmailId } from "../../../setmo/src/lib/realcalls-crypto";
import { emailId } from "../sources/callrail";
import { signRequest, verifySignature, sha256hex } from "./shared";
import { makeViewer, type ViewerDeps } from "./viewer";
import { numberMessages } from "./notifier";
import { planStatChanges, readNumbersMessage, scopeRows, type StoredStat } from "../../../setmo/src/lib/realcalls-numbers";
import { SHARED_SKILL_KEYS } from "../grade/rubrics";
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

test("the box's numbers are what SetMo accepts, and a reassignment moves the call between people", () => {
  const day = "2026-12-03";
  const before = numberMessages("acct-1", [
    { day, officeId: "off-1", staffUserId: "u-sam", graded: 2, overallSum: 7.4, skillSums: { rapport: 8, closing: 6 } },
    { day, officeId: "off-1", staffUserId: null, graded: 1, overallSum: 3.1, skillSums: { rapport: 3, closing: 2 } },
  ], "2026-11-30", "2026-12-04");
  const read = readNumbersMessage(JSON.parse(JSON.stringify(before[0])));
  assert.ok(read, "SetMo refused the box's message");
  const scope = { officeIds: new Set(["off-1"]), people: new Set(["u-sam", "u-kim"]), skills: SHARED_SKILL_KEYS };
  const first = planStatChanges([], scopeRows(read.rows, scope));
  assert.equal(first.create.length, 2);

  // Stored as SetMo would; the same message again changes nothing.
  const stored: StoredStat[] = first.create.map((r, i) => ({ ...r, id: `row-${i}` }));
  const again = planStatChanges(stored, scopeRows(read.rows, scope));
  assert.deepEqual([again.create.length, again.update.length, again.remove.length], [0, 0, 0]);

  // A manager says Kim took the unmatched call: the box's totals move, and so do SetMo's.
  const after = numberMessages("acct-1", [
    { day, officeId: "off-1", staffUserId: "u-sam", graded: 2, overallSum: 7.4, skillSums: { rapport: 8, closing: 6 } },
    { day, officeId: "off-1", staffUserId: null, graded: 0, overallSum: 0, skillSums: { rapport: 0, closing: 0 } },
    { day, officeId: "off-1", staffUserId: "u-kim", graded: 1, overallSum: 3.1, skillSums: { rapport: 3, closing: 2 } },
  ], "2026-11-30", "2026-12-04");
  const moved = planStatChanges(stored, scopeRows(readNumbersMessage(JSON.parse(JSON.stringify(after[0])))!.rows, scope));
  assert.deepEqual(moved.create.map((r) => r.staffUserId), ["u-kim"]);
  assert.deepEqual(moved.remove, [stored.find((r) => r.staffUserId === null)!.id]);
  assert.equal(moved.update.length, 0);

  // Someone outside the account, or an impossible score, never gets in.
  assert.equal(scopeRows([{ day, officeId: "off-9", staffUserId: "u-x", graded: 1, overallSum: 3, skillSums: {} }], scope).length, 0);
  assert.equal(readNumbersMessage({ ...before[0], rows: [{ day, officeId: "off-1", staffUserId: "u-sam", graded: 1, overallSum: 9, skillSums: {} }] }), null);
});

test("a staff email SetMo puts in the roster matches CallRail's agent_email in the box, as a hash on both sides", () => {
  assert.equal(staffEmailId("Sam.Ortiz@Example.com"), emailId(" sam.ortiz@example.com"));
  assert.ok(!staffEmailId("sam@example.com").includes("@"));
  assert.notEqual(staffEmailId("sam@example.com"), emailId("kim@example.com"));
});
