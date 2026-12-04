// CallRail: the client (against a stand-in CallRail), the hourly check, and the
// connect / status / disconnect routes SetMo calls. Made-up calls only.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { CallRailError, callInput, emailId, makeCallRailClient, skipReason, type CallRailCall, type CallRailClient } from "../sources/callrail";
import { makeCallRailPoller, type CallRailDeps } from "./callrail";
import { makeSync, type SyncDeps } from "./sync";
import { signRequest } from "./shared";
import type { CustomerSettings } from "../pipeline/types";
import type { SourceStatus } from "../aws/store";

const SETTINGS: CustomerSettings = {
  customerId: "cust-1", baaSignedAt: "2026-12-01T00:00:00Z", enabled: true, services: ["IMPLANT"], keepDays: 30, namesOnScreen: true, monthlyCap: null,
  filters: { lines: [], newCallersOnly: false, minSeconds: 60 },
  offices: [{ id: "off-1", name: "North Dental", callrailCompanyId: "COM1" }, { id: "off-2", name: "South Dental", callrailCompanyId: "COM2" }],
  practiceNames: ["Bright Dental"], doctorNames: [],
};

// ---------------- the client ----------------
type Req = { url: string; headers: Record<string, string> };
function fakeFetch(routes: (url: URL) => Response) {
  const seen: Req[] = [];
  const f = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ url: url.toString(), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])) });
    return routes(url);
  }) as unknown as typeof fetch;
  return { f, seen };
}
const jsonRes = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

test("client: the key goes only to CallRail's API, as CallRail asks; accounts are found by their 9-digit number", async () => {
  const { f, seen } = fakeFetch((u) => (u.pathname === "/v3/a.json" ? jsonRes({ accounts: [{ id: "ACCabc123", numeric_id: 123456789, name: "Bright", hipaa_account: true }] }) : jsonRes({}, 404)));
  const cr = makeCallRailClient("crkey_0123456789abcdef", f);
  assert.deepEqual(await cr.findAccount("123456789"), { pathId: "123456789", name: "Bright", hipaa: true });
  assert.equal(await cr.findAccount("999"), null);
  assert.equal(seen[0].headers.authorization, 'Token token="crkey_0123456789abcdef"');
  assert.equal(seen[0].headers["request-from"], "setmo_real_calls");
  assert.ok(seen.every((r) => r.url.startsWith("https://api.callrail.com/v3/")));
});

test("client: pages of calls are followed on CallRail's API only", async () => {
  const page1 = { calls: [{ id: "CAL1" }], has_next_page: true, next_page: "https://api.callrail.com/v3/a/123/calls.json?offset=250" };
  const { f } = fakeFetch((u) => (u.searchParams.get("offset") ? jsonRes({ calls: [{ id: "CAL2" }], has_next_page: false }) : jsonRes(page1)));
  const cr = makeCallRailClient("crkey_0123456789abcdef", f);
  const seen = fakeFetch(() => jsonRes({ calls: [], has_next_page: false }));
  await makeCallRailClient("crkey_0123456789abcdef", seen.f).calls("123", { start: "2026-12-04T12:35:00.000Z", end: "2026-12-04T15:35:00.000Z" }, 100);
  const q = new URL(seen.seen[0].url).searchParams;
  // Times in UTC, said so, to the minute; only fields CallRail lists as selectable.
  assert.deepEqual([q.get("start_date"), q.get("end_date"), q.get("time_zone"), q.get("fields")], ["2026-12-04T12:35", "2026-12-04T15:35", "Etc/UTC", "company_id,tracker_id,agent_email,first_call,call_type"]);
  assert.deepEqual((await cr.calls("123", { start: "2026-12-04T12:00:00.000Z", end: "2026-12-04T15:00:00.000Z" }, 100)).map((c) => c.id), ["CAL1", "CAL2"]);
  const evil = fakeFetch(() => jsonRes({ ...page1, next_page: "https://evil.example/steal" }));
  await assert.rejects(makeCallRailClient("crkey_0123456789abcdef", evil.f).calls("123", { start: "2026-12-04T12:00:00.000Z", end: "2026-12-04T15:00:00.000Z" }, 100), /Not CallRail's API/);
});

test("client: recordings download through checked redirects, without the API key, up to a size limit", async () => {
  const { f, seen } = fakeFetch((u) => {
    if (u.host === "app.callrail.com") return new Response(null, { status: 302, headers: { location: "https://calltrk-production.s3.amazonaws.com/x/rec.mp3?X-Amz-Signature=abc" } });
    if (u.host.endsWith(".amazonaws.com")) return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "audio/mpeg" } });
    return new Response(null, { status: 500 });
  });
  const cr = makeCallRailClient("crkey_0123456789abcdef", f);
  assert.deepEqual([...(await cr.download("http://app.callrail.com/calls/CAL1/recording/redirect?access_key=k", 100))], [1, 2, 3, 4]);
  assert.ok(seen[0].url.startsWith("https://app.callrail.com/")); // http upgraded
  assert.ok(seen.every((r) => !r.headers.authorization), "the API key went with a download");
  await assert.rejects(cr.download("https://evil.example/rec.mp3", 100), /Unexpected recording host/);
  await assert.rejects(cr.download("http://app.callrail.com/calls/CAL1/recording/redirect?access_key=k", 3), /too large/);
  const missing = makeCallRailClient("crkey_0123456789abcdef", fakeFetch(() => jsonRes({ error: "nope" }, 404)).f);
  assert.equal(await missing.recordingUrl("123", "CAL1"), null);
});

const CALL: CallRailCall = {
  id: "CAL1", answered: true, voicemail: false, direction: "inbound", duration: 120, start_time: "2026-12-04T14:00:00Z",
  recording: "https://api.callrail.com/v3/a/123/calls/CAL1/recording.json", company_id: "COM1", agent_email: "Sam@Example.com",
  customer_name: "Maria Lopez", customer_phone_number: "+15125550123", tracking_phone_number: "+15125550100", business_phone_number: "+15125550111", first_call: true,
};

test("a CallRail call becomes intake details; calls that wouldn't be graded are skipped before any download", () => {
  const i = callInput(CALL);
  assert.equal(i.phoneSystemUserId, emailId("sam@example.com ")); // staff emails only ever as a hash
  assert.ok(i.phoneSystemUserId!.startsWith("email:") && !i.phoneSystemUserId!.includes("@"));
  assert.deepEqual([i.callrailCompanyId, i.practiceLine, i.answeredLine, i.firstCall, i.durationSeconds], ["COM1", "+15125550100", "+15125550111", true, 120]);
  assert.deepEqual(i.caller, { name: "Maria Lopez", phone: "+15125550123" }); // so masking knows the caller
  assert.equal(skipReason(CALL, SETTINGS), null);
  assert.equal(skipReason({ ...CALL, voicemail: true }, SETTINGS), "not_answered");
  assert.equal(skipReason({ ...CALL, recording: null }, SETTINGS), "no_recording");
  assert.equal(skipReason({ ...CALL, duration: 30 }, SETTINGS), "too_short");
  assert.equal(skipReason(CALL, { filters: { ...SETTINGS.filters, lines: ["(512) 555-0199"] } }), "not_a_tracked_line");
  assert.equal(skipReason({ ...CALL, first_call: false }, { filters: { ...SETTINGS.filters, newCallersOnly: true } }), "returning_caller");
});

// ---------------- the hourly check ----------------
function pollerSetup(over: { settings?: CustomerSettings; hipaa?: boolean; calls?: CallRailCall[]; failDownload?: string; graded?: number; seen?: string[] } = {}) {
  const writes: { kind: "json" | "bytes"; key: string; value?: unknown }[] = [];
  const claims = new Set(over.seen ?? []);
  const released: string[] = [];
  const state = { cursor: null as string | null, status: null as { status: string; counts: Record<string, number> } | null, listedWith: null as { start: string; end: string } | null };
  const client: CallRailClient = {
    async findAccount(id) { return { pathId: id, name: "Bright", hipaa: over.hipaa ?? true }; },
    async companies() { return []; },
    async calls(_p, range) { state.listedWith = range; return over.calls ?? []; },
    async recordingUrl(_p, callId) { return `https://calltrk-production.s3.amazonaws.com/${callId}.mp3?X-Amz-Signature=secret`; },
    async download(url) { if (over.failDownload && url.includes(over.failDownload)) throw new CallRailError(500, "boom"); return new Uint8Array([9, 9, 9]); },
  };
  const deps: CallRailDeps = {
    store: {
      async customersWithSource() { return ["cust-1"]; },
      async getSettings() { return over.settings ?? SETTINGS; },
      async getSourceCredential() { return { accountId: "123456789", apiKey: "crkey_0123456789abcdef" }; },
      async getCursor() { return state.cursor; },
      async setCursor(_c, _s, at) { state.cursor = at; },
      async setSourceStatus(_c, _s, st) { state.status = st; },
      async gradedThisMonth() { return over.graded ?? 0; },
      async claimExternalId(_c, _s, ext, callId) { if (claims.has(ext)) return { status: "seen", callId: "earlier" }; claims.add(ext); return { status: "new" }; },
      async releaseExternalId(_c, _s, ext) { claims.delete(ext); released.push(ext); },
    },
    inbox: { async putJson(key, value) { writes.push({ kind: "json", key, value }); }, async putBytes(key) { writes.push({ kind: "bytes", key }); } },
    client: () => client,
    now: () => new Date("2026-12-04T16:00:00Z"),
  };
  return { deps, writes, released, state };
}

const quietly = async (fn: () => Promise<void>) => {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines.join("\n");
};

test("hourly check: an answered, recorded call is downloaded once, details first; the rest are skipped without a download", async () => {
  const calls: CallRailCall[] = [
    CALL,
    { ...CALL, id: "CAL2", voicemail: true },
    { ...CALL, id: "CAL3", duration: 30 },
    { ...CALL, id: "CAL4", start_time: "2026-12-04T15:50:00Z" }, // too fresh: its recording may not be attached yet
    { ...CALL, id: "CAL5", company_id: "COM9", tracking_phone_number: "+15125550199" }, // an office nobody mapped
    { ...CALL, id: "CAL6" }, // taken in an earlier run
  ];
  const t = pollerSetup({ calls, seen: ["CAL6"] });
  const logs = await quietly(() => makeCallRailPoller(() => t.deps)());
  assert.deepEqual(t.state.listedWith, { start: "2026-12-04T12:35:00.000Z", end: "2026-12-04T15:35:00.000Z" }); // first check: the last few hours
  assert.deepEqual(t.state.status?.counts, { listed: 5, queued: 1, alreadyIn: 1, skipped: 2, noOffice: 1, failed: 0 });
  assert.equal(t.state.status?.status, "ok");
  assert.equal(t.state.cursor, "2026-12-04T15:35:00.000Z");
  assert.deepEqual(t.writes.map((w) => w.kind), ["json", "bytes"]); // the recording's arrival starts transcription
  const pending = t.writes[0].value as { meta: Record<string, unknown>; recordingKey: string };
  assert.equal(t.writes[1].key, pending.recordingKey);
  assert.match(pending.recordingKey, /^recordings\/cust-1\/[0-9a-f-]+\.mp3$/);
  assert.equal(pending.meta.officeId, "off-1");
  assert.equal(pending.meta.source, "callrail");
  assert.equal(pending.meta.externalId, "CAL1");
  assert.equal(pending.meta.phoneSystemUserId, emailId("sam@example.com"));
  assert.equal(pending.meta.language, undefined); // Transcribe picks English or Spanish
  assert.ok(!/5550|Maria|https?:|Signature|@/.test(logs), logs); // logs: ids and counts only
});

test("hourly check: a failed download releases the call and the next check starts from it", async () => {
  const t = pollerSetup({ calls: [CALL, { ...CALL, id: "CAL7", start_time: "2026-12-04T14:30:00Z" }], failDownload: "CAL1" });
  await quietly(() => makeCallRailPoller(() => t.deps)());
  assert.deepEqual(t.released, ["CAL1"]);
  assert.equal(t.state.status?.status, "partial");
  assert.equal(t.state.status?.counts.queued, 1);
  assert.equal(t.state.cursor, "2026-12-04T14:00:00Z");
  // The next check overlaps by three hours, so CAL1 is seen again.
  const again = pollerSetup({ calls: [CALL] });
  again.state.cursor = t.state.cursor;
  await quietly(() => makeCallRailPoller(() => again.deps)());
  assert.equal(again.state.listedWith?.start, "2026-12-04T11:00:00.000Z");
});

test("hourly check: nothing is pulled off a Healthcare plan, without the BAA, or past the monthly cap", async () => {
  const notHipaa = pollerSetup({ hipaa: false, calls: [CALL] });
  await quietly(() => makeCallRailPoller(() => notHipaa.deps)());
  assert.equal(notHipaa.state.status?.status, "not_hipaa");
  assert.equal(notHipaa.state.listedWith, null);
  const off = pollerSetup({ settings: { ...SETTINGS, enabled: false }, calls: [CALL] });
  await quietly(() => makeCallRailPoller(() => off.deps)());
  assert.equal(off.state.status?.status, "off");
  assert.equal(off.writes.length, 0);
  const capped = pollerSetup({ settings: { ...SETTINGS, monthlyCap: 10 }, graded: 10, calls: [CALL] });
  await quietly(() => makeCallRailPoller(() => capped.deps)());
  assert.equal(capped.state.status?.status, "monthly_cap");
  assert.equal(capped.state.listedWith, null);
  assert.equal(capped.writes.length, 0);
});

// ---------------- connect / status / disconnect (SetMo → box) ----------------
const NOW = Date.parse("2026-12-04T15:00:00Z");
function signedEv(method: string, payload?: unknown): APIGatewayProxyEvent {
  const path = "/v1/sync/customers/cust-1/callrail";
  const b = payload === undefined ? "" : JSON.stringify(payload);
  const ts = String(Math.floor(NOW / 1000));
  return {
    httpMethod: method, resource: "/v1/sync/customers/{customerId}/callrail", path, pathParameters: { customerId: "cust-1" },
    headers: { "X-SetMo-Timestamp": ts, "X-SetMo-Signature": signRequest("sync-secret", ts, method, path, b) }, queryStringParameters: null, body: b || null,
  } as unknown as APIGatewayProxyEvent;
}
function syncSetup(account: { hipaa: boolean } | null | "refused") {
  const stored: Record<string, { accountId: string; apiKey: string }> = {};
  const client: CallRailClient = {
    async findAccount(id) { if (account === "refused") throw new CallRailError(401, "no"); return account ? { pathId: id, name: "Bright", hipaa: account.hipaa } : null; },
    async companies() { return [{ id: "COM1", name: "North Dental" }, { id: "COM2", name: "South Dental" }]; },
    async calls() { return []; }, async recordingUrl() { return null; }, async download() { return new Uint8Array(); },
  };
  const deps: SyncDeps = {
    store: {
      async putSettings() {}, async replaceRoster() {},
      async putSourceCredential(c, _s, cred) { stored[c] = cred; },
      async getSourceCredential(c) { return stored[c] ?? null; },
      async sourceStatus(c): Promise<SourceStatus | null> { return stored[c] ? { accountId: stored[c].accountId, last4: stored[c].apiKey.slice(-4), connectedAt: "2026-12-04T15:00:00.000Z", lastRunAt: null, lastStatus: null, lastCounts: null } : null; },
      async deleteSourceCredential(c) { delete stored[c]; },
    },
    secret: async () => "sync-secret",
    callrail: () => client,
    now: () => NOW,
  };
  return { deps, stored };
}
const KEY = "crkey_0123456789abcdef";

test("connect: the key is checked with CallRail first (Healthcare plan only), sealed in the box, never echoed", async () => {
  const refused = syncSetup("refused");
  const r1 = await makeSync(() => refused.deps)(signedEv("PUT", { accountId: "123456789", apiKey: KEY }));
  assert.equal(r1.statusCode, 422);
  assert.equal(JSON.parse(r1.body).error, "key_refused");
  const notHipaa = syncSetup({ hipaa: false });
  const r2 = await makeSync(() => notHipaa.deps)(signedEv("PUT", { accountId: "123456789", apiKey: KEY }));
  assert.equal(JSON.parse(r2.body).error, "not_hipaa");
  assert.deepEqual(notHipaa.stored, {});
  const ok = syncSetup({ hipaa: true });
  const r3 = await makeSync(() => ok.deps)(signedEv("PUT", { accountId: "123456789", apiKey: KEY }));
  assert.equal(r3.statusCode, 200);
  assert.deepEqual(JSON.parse(r3.body).companies.map((c: { id: string }) => c.id), ["COM1", "COM2"]);
  assert.ok(!r3.body.includes(KEY));
  assert.deepEqual(ok.stored["cust-1"], { accountId: "123456789", apiKey: KEY });
  // Status never carries the key; disconnect removes it.
  const st = await makeSync(() => ok.deps)(signedEv("GET"));
  assert.equal(JSON.parse(st.body).connected, true);
  assert.equal(JSON.parse(st.body).last4, "cdef");
  assert.ok(!st.body.includes(KEY));
  assert.equal((await makeSync(() => ok.deps)(signedEv("DELETE"))).statusCode, 200);
  assert.deepEqual(ok.stored, {});
  assert.equal(JSON.parse((await makeSync(() => ok.deps)(signedEv("GET"))).body).connected, false);
  // Unsigned or tampered requests never reach CallRail.
  const tampered = signedEv("PUT", { accountId: "123456789", apiKey: KEY });
  tampered.body = JSON.stringify({ accountId: "987654321", apiKey: KEY });
  assert.equal((await makeSync(() => ok.deps)(tampered)).statusCode, 401);
});
