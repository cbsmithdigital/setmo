// Lambda handlers with stand-in dependencies (no AWS, made-up calls only).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { SignJWT, exportSPKI, generateKeyPair } from "jose";
import { makeIntake, estimateSeconds, type IntakeDeps } from "./intake";
import { makeSync, type SyncDeps } from "./sync";
import { makeViewer, type ViewerDeps } from "./viewer";
import { makeProcessor, type ProcessorDeps } from "./processor";
import { addDays, makeNotifier, numberMessages, WINDOW_DAYS } from "./notifier";
import { sha256hex, signRequest } from "./shared";
import type { RawCall } from "../aws/inbox";
import type { StaffDayTotal } from "../aws/store";
import type { CallRecord, CustomerSettings, StaffMember } from "../pipeline/types";
import type { MaskKey, Turn } from "../mask/types";

const ev = (over: Partial<APIGatewayProxyEvent>): APIGatewayProxyEvent =>
  ({ httpMethod: "GET", resource: "/", path: "/", headers: {}, queryStringParameters: null, pathParameters: null, body: null, ...over }) as APIGatewayProxyEvent;
const body = (r: { body: string }) => JSON.parse(r.body);

const SETTINGS: CustomerSettings = {
  customerId: "cust-1", baaSignedAt: "2026-12-01T00:00:00Z", enabled: true, services: ["IMPLANT", "DENTURE"], keepDays: 30, namesOnScreen: true, monthlyCap: null,
  filters: { lines: [], newCallersOnly: false, minSeconds: 60 },
  offices: [{ id: "off-1", name: "Bright Smiles Dental", ghlLocationId: "loc-1" }, { id: "off-2", name: "Bright Smiles North", lines: ["480-555-0200"] }],
  practiceNames: ["Bright Smiles Dental"], doctorNames: [],
};

// ---------------- intake ----------------
function intakeDeps(over: Partial<{ settings: CustomerSettings | null; failPut: boolean }> = {}) {
  const puts: { key: string; call: RawCall }[] = [];
  const sent: unknown[] = [];
  const seen = new Map<string, string>();
  const released: string[] = [];
  const pending: { key: string; value: unknown }[] = [];
  const deps: IntakeDeps = {
    store: {
      async getSettings() { return over.settings === undefined ? SETTINGS : over.settings; },
      async customerForApiKey(h) { return h === sha256hex("rck_live_good") ? "cust-1" : null; },
      async hookSecretHash(c, s) { return c === "cust-1" && s === "ghl" ? sha256hex("hook-secret") : null; },
      async claimExternalId(c, s, ext, callId) {
        const k = `${c}|${s}|${ext}`;
        if (seen.has(k)) return { status: "seen", callId: seen.get(k)! };
        seen.set(k, callId);
        return { status: "new" };
      },
      async releaseExternalId(c, s, ext) { released.push(`${c}|${s}|${ext}`); seen.delete(`${c}|${s}|${ext}`); },
    },
    inbox: {
      async put(key, call) { if (over.failPut) throw new Error("S3 down"); puts.push({ key, call }); },
      async putJson(key, value) { pending.push({ key, value }); },
    },
    queue: { async send(m) { sent.push(m); } },
    presign: async (key, contentType) => `https://inbox.s3.example/${key}?ct=${contentType}&sig=x`,
    now: () => new Date("2026-12-04T15:00:00Z"),
  };
  return { deps, puts, sent, released, pending };
}
const apiCall = (payload: unknown, key = "rck_live_good") => ev({ httpMethod: "POST", resource: "/v1/calls", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify(payload) });
const CALL = { externalId: "ext-1", officeId: "off-1", direction: "inbound", durationSeconds: 180, caller: { name: "Maria Gonzalez" }, transcript: [{ speaker: "staff", text: "Bright Smiles, this is Sam." }, { speaker: "caller", text: "Hi, it's Maria." }] };

test("Calls API: a call is written to the inbox and queued by id only", async () => {
  const t = intakeDeps();
  const r = await makeIntake(() => t.deps)(apiCall(CALL));
  assert.equal(r.statusCode, 202);
  const { callId } = body(r);
  assert.equal(t.puts[0].key, `calls/cust-1/${callId}.json`);
  assert.equal(t.puts[0].call.meta.officeId, "off-1");
  assert.equal(t.puts[0].call.meta.receivedAt, "2026-12-04T15:00:00.000Z");
  assert.deepEqual(t.sent, [{ customerId: "cust-1", callId, inboxKey: `calls/cust-1/${callId}.json` }]);
  assert.equal(r.headers?.["cache-control"], "no-store");
});

test("Calls API: bad key, no BAA, unknown or unclear office, bad body, duplicates", async () => {
  assert.equal((await makeIntake(() => intakeDeps().deps)(apiCall(CALL, "rck_live_bad"))).statusCode, 401);
  const noBaa = intakeDeps({ settings: { ...SETTINGS, baaSignedAt: null } });
  assert.equal((await makeIntake(() => noBaa.deps)(apiCall(CALL))).statusCode, 403);
  assert.equal(noBaa.puts.length, 0); // nothing stored without a BAA
  assert.equal((await makeIntake(() => intakeDeps().deps)(apiCall({ ...CALL, officeId: "off-9" }))).statusCode, 422);
  assert.equal((await makeIntake(() => intakeDeps().deps)(apiCall({ ...CALL, officeId: undefined }))).statusCode, 422); // two offices, no hint
  const byLine = intakeDeps();
  assert.equal((await makeIntake(() => byLine.deps)(apiCall({ ...CALL, officeId: undefined, practiceLine: "(480) 555-0200" }))).statusCode, 202);
  assert.equal(byLine.puts[0].call.meta.officeId, "off-2");
  const bad = await makeIntake(() => intakeDeps().deps)(apiCall({ ...CALL, transcript: [] }));
  assert.equal(bad.statusCode, 422);
  assert.ok(!bad.body.includes("Maria")); // issue paths and codes only
  const t = intakeDeps();
  const first = await makeIntake(() => t.deps)(apiCall(CALL));
  const again = await makeIntake(() => t.deps)(apiCall(CALL));
  assert.equal(again.statusCode, 200);
  assert.deepEqual(body(again), { callId: body(first).callId, duplicate: true });
  assert.equal(t.puts.length, 1);
});

test("Calls API: if storing fails, the source id is released so its retry isn't a duplicate", async () => {
  const t = intakeDeps({ failPut: true });
  const r = await makeIntake(() => t.deps)(apiCall(CALL));
  assert.equal(r.statusCode, 500);
  assert.deepEqual(t.released, ["cust-1|api|ext-1"]);
  assert.ok(!r.body.includes("S3 down"));
});

test("GHL push: secret checked, contact details kept only as values to mask, office from the location", async () => {
  const ghl = (key: string) =>
    ev({
      httpMethod: "POST", resource: "/hooks/{source}/{customerId}", pathParameters: { source: "ghl", customerId: "cust-1" }, queryStringParameters: { key },
      body: JSON.stringify({ location: { id: "loc-1" }, user: { id: "ghl-77" }, contact_id: "c1", full_name: "Maria Gonzalez", phone: "+14805550142", customData: { transcript: "thanks for calling this is sam how can i help", direction: "Inbound", duration: "125" } }),
    });
  assert.equal((await makeIntake(() => intakeDeps().deps)(ghl("wrong"))).statusCode, 403);
  const t = intakeDeps();
  const r = await makeIntake(() => t.deps)(ghl("hook-secret"));
  assert.equal(r.statusCode, 202);
  const m = t.puts[0].call.meta;
  assert.equal(m.officeId, "off-1");
  assert.equal(m.direction, "inbound");
  assert.equal(m.durationSeconds, 125);
  assert.equal(m.phoneSystemUserId, "ghl-77");
  assert.equal(m.caller?.name, "Maria Gonzalez");
  assert.deepEqual(t.puts[0].call.turns, [{ speaker: "unknown", text: "thanks for calling this is sam how can i help" }]);
  assert.equal(estimateSeconds([{ speaker: "x", text: "word ".repeat(250) }]), 100);
});

test("uploads: call details wait in the inbox and an upload link comes back; only audio types", async () => {
  const t = intakeDeps();
  const upload = (payload: unknown) => ev({ httpMethod: "POST", resource: "/v1/uploads", headers: { authorization: "Bearer rck_live_good" }, body: JSON.stringify(payload) });
  const { transcript: _t, ...details } = CALL;
  const r = await makeIntake(() => t.deps)(upload({ ...details, contentType: "audio/mpeg" }));
  assert.equal(r.statusCode, 200);
  const b = body(r);
  assert.match(b.uploadUrl, new RegExp(`recordings/cust-1/${b.callId}\.mp3`));
  assert.equal(b.method, "PUT");
  assert.equal(t.pending[0].key, `pending/cust-1/${b.callId}.json`);
  const p = t.pending[0].value as { meta: { language?: string; officeId: string }; recordingKey: string };
  assert.equal(p.recordingKey, `recordings/cust-1/${b.callId}.mp3`);
  assert.equal(p.meta.language, undefined); // Transcribe will pick English or Spanish
  assert.equal(t.sent.length, 0); // queued only once it's transcribed
  assert.equal((await makeIntake(() => t.deps)(upload({ ...details, externalId: "ext-2", contentType: "video/mp4" }))).statusCode, 422);
  const noBaa = intakeDeps({ settings: { ...SETTINGS, enabled: false } });
  assert.equal((await makeIntake(() => noBaa.deps)(upload({ ...details, contentType: "audio/wav" }))).statusCode, 403);
});

// ---------------- sync ----------------
function syncDeps() {
  const saved: { settings?: CustomerSettings; creds?: unknown; roster?: StaffMember[] } = {};
  const deps: SyncDeps = {
    store: {
      async putSettings(s, c) { saved.settings = s; saved.creds = c; },
      async replaceRoster(_c, staff) { saved.roster = staff; },
      async putSourceCredential() {}, async getSourceCredential() { return null; }, async sourceStatus() { return null; }, async deleteSourceCredential() {},
    },
    secret: async () => "sync-secret",
    callrail: () => { throw new Error("no CallRail calls expected"); },
    now: () => Date.parse("2026-12-04T15:00:00Z"),
  };
  return { deps, saved };
}
const signed = (path: string, payload: unknown, opts: { ts?: number; secret?: string; resource: string }) => {
  const b = JSON.stringify(payload);
  const ts = String(opts.ts ?? Math.floor(Date.parse("2026-12-04T15:00:00Z") / 1000));
  return ev({ httpMethod: "PUT", resource: opts.resource, path, pathParameters: { customerId: "cust-1" }, headers: { "X-SetMo-Timestamp": ts, "X-SetMo-Signature": signRequest(opts.secret ?? "sync-secret", ts, "PUT", path, b) }, body: b });
};
const { customerId: _omit, ...SETTINGS_BODY_BASE } = SETTINGS;
const SETTINGS_BODY = { ...SETTINGS_BODY_BASE, apiKeyHashes: [sha256hex("rck_live_good")], hookSecretHashes: { ghl: sha256hex("hook-secret") } };

test("sync: signed settings and roster are stored; bad or stale signatures are refused", async () => {
  const s = syncDeps();
  const ok = await makeSync(() => s.deps)(signed("/v1/sync/customers/cust-1", SETTINGS_BODY, { resource: "/v1/sync/customers/{customerId}" }));
  assert.equal(ok.statusCode, 200);
  assert.equal(s.saved.settings?.customerId, "cust-1");
  assert.deepEqual(s.saved.creds, { apiKeyHashes: [sha256hex("rck_live_good")], hookSecretHashes: { ghl: sha256hex("hook-secret") } });
  const roster = await makeSync(() => s.deps)(signed("/v1/sync/customers/cust-1/roster", { staff: [{ userId: "u-sam", officeId: "off-1", firstName: "Sam", lastName: "Ortiz", phoneSystemIds: ["ghl-77"], lines: [] }] }, { resource: "/v1/sync/customers/{customerId}/roster" }));
  assert.equal(roster.statusCode, 200);
  assert.equal(s.saved.roster?.length, 1);
  assert.equal((await makeSync(() => syncDeps().deps)(signed("/v1/sync/customers/cust-1", SETTINGS_BODY, { resource: "/v1/sync/customers/{customerId}", secret: "wrong" }))).statusCode, 401);
  const stale = Math.floor(Date.parse("2026-12-04T14:50:00Z") / 1000);
  assert.equal((await makeSync(() => syncDeps().deps)(signed("/v1/sync/customers/cust-1", SETTINGS_BODY, { resource: "/v1/sync/customers/{customerId}", ts: stale }))).statusCode, 401);
  const plaintextKey = await makeSync(() => syncDeps().deps)(signed("/v1/sync/customers/cust-1", { ...SETTINGS_BODY, apiKeyHashes: ["rck_live_good"] }, { resource: "/v1/sync/customers/{customerId}" }));
  assert.equal(plaintextKey.statusCode, 422); // keys travel as hashes only
});

// ---------------- viewer ----------------
const NOW = new Date("2026-12-10T12:00:00Z");
const RECORD: CallRecord = {
  callId: "call-1", customerId: "cust-1", officeId: "off-1", source: "api", externalId: "e1", receivedAt: "2026-12-04T15:00:00.000Z", startedAt: null,
  durationSeconds: 200, direction: "inbound", status: "graded", staff: { userId: "u-sam", firstName: "Sam", how: "greeting" }, usage: [], expiresAt: "2027-01-03T15:00:00.000Z",
  triage: { isOpportunity: true, callReason: "new_patient", callType: "IMPLANT", confidence: "high" },
  grade: { rubricId: "implant.v1", service: "IMPLANT", overall: 4.1, booked: true, skills: [{ key: "rapport", name: "Rapport", tier: "universal", score: 4.2, reasoning: "Warm with [CALLER]." }], wins: ["Used [CALLER]'s name"], misses: [], phrases: [], coaching: null, nextScenario: null, narrative: "[CALLER] booked a consult.", outcome: { disposition: "booked", leadStates: [], primaryBlocker: "none", bookedQuality: null, recoverable: true, nextAction: null, transcriptQuality: "good" } },
};
const TRANSCRIPT: Turn[] = [{ speaker: "caller", text: "Hi, I'm [CALLER], call me at [PHONE_1]." }];
const KEY: MaskKey = { version: 1, labels: { "[CALLER]": { kind: "CALLER", value: "Maria" }, "[PHONE_1]": { kind: "PHONE", value: "480-555-0142" } }, originals: [["Maria Gonzalez", "480-555-0142"]] };

async function viewerSetup(over: Partial<{ settings: CustomerSettings; transcript: Turn[] | null }> = {}) {
  const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
  const pem = await exportSPKI(publicKey);
  const audits: unknown[] = [];
  let record = RECORD;
  const deps: ViewerDeps = {
    store: {
      async getRecord(id) { return id === record.callId ? record : null; },
      async getTranscript() { return over.transcript === undefined ? TRANSCRIPT : over.transcript; },
      async getKey() { return KEY; },
      async getSettings() { return over.settings ?? SETTINGS; },
      async getRoster() { return [{ userId: "u-kim", officeId: "off-1", firstName: "Kim", lastName: "Lee", phoneSystemIds: [], lines: [] }]; },
      async list(index, id) { return { items: (index === "byOffice" ? id === "off-1" : id === "u-sam") ? [record] : [], cursor: null }; },
      async assignStaff(r, staff) { record = { ...r, staff }; return record; },
      async audit(e) { audits.push(e); },
    },
    passKey: async () => pem,
    now: () => NOW,
  };
  const pass = (claims: Record<string, unknown>, opts: { iat?: number } = {}) =>
    new SignJWT(claims).setProtectedHeader({ alg: "ES256" }).setIssuer("setmo").setAudience("realcalls").setSubject(String(claims.sub)).setIssuedAt(opts.iat ?? Math.floor(NOW.getTime() / 1000)).setExpirationTime(Math.floor(NOW.getTime() / 1000) + 600).sign(privateKey);
  return { deps, audits, pass };
}
const view = (token: string, over: Partial<APIGatewayProxyEvent>) => ev({ headers: { authorization: `Bearer ${token}` }, ...over });
const MANAGER = { sub: "u-boss", cust: "cust-1", role: "manager", offices: ["off-1"], mfa: true };

test("viewer: a manager opens a call within the window and sees real names; the view is logged", async () => {
  const v = await viewerSetup();
  const r = await makeViewer(() => v.deps)(view(await v.pass(MANAGER), { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" } }));
  assert.equal(r.statusCode, 200);
  const b = body(r);
  assert.equal(b.namesShown, true);
  assert.equal(b.transcript[0].text, "Hi, I'm Maria Gonzalez, call me at 480-555-0142.");
  assert.equal(b.call.grade.wins[0], "Used Maria's name");
  assert.equal(r.headers?.["cache-control"], "no-store");
  assert.deepEqual(v.audits.map((a) => (a as { action: string; userId: string }).action + ":" + (a as { userId: string }).userId), ["view:u-boss"]);
});

test("viewer: names off shows labels; after the window, notes read as plain words; lists never carry names", async () => {
  const off = await viewerSetup({ settings: { ...SETTINGS, namesOnScreen: false } });
  const b1 = body(await makeViewer(() => off.deps)(view(await off.pass(MANAGER), { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" } })));
  assert.equal(b1.namesShown, false);
  assert.equal(b1.transcript[0].text, TRANSCRIPT[0].text);
  const gone = await viewerSetup({ transcript: null });
  const b2 = body(await makeViewer(() => gone.deps)(view(await gone.pass(MANAGER), { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" } })));
  assert.equal(b2.transcript, null);
  assert.equal(b2.call.grade.wins[0], "Used the caller's name");
  const list = body(await makeViewer(() => gone.deps)(view(await gone.pass(MANAGER), { resource: "/v1/calls", queryStringParameters: { officeId: "off-1" } })));
  assert.equal(list.items[0].narrative, "the caller booked a consult.");
});

test("viewer: passes are checked (signature, MFA, age), and people see only their own calls or offices", async () => {
  const v = await viewerSetup();
  const handler = makeViewer(() => v.deps);
  const other = await viewerSetup(); // a pass signed by someone else's key
  assert.equal((await handler(view(await other.pass(MANAGER), { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" } }))).statusCode, 401);
  assert.equal((await handler(view(await v.pass({ ...MANAGER, mfa: false }), { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" } }))).statusCode, 401);
  const old = Math.floor(NOW.getTime() / 1000) - 3600;
  assert.equal((await handler(view(await v.pass(MANAGER, { iat: old }), { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" } }))).statusCode, 401);
  assert.equal((await handler(view(await v.pass({ ...MANAGER, offices: ["off-2"] }), { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" } }))).statusCode, 404);
  assert.equal((await handler(view(await v.pass({ ...MANAGER, offices: ["off-2"] }), { resource: "/v1/calls", queryStringParameters: { officeId: "off-1" } }))).statusCode, 403);
  const sam = { sub: "u-sam", cust: "cust-1", role: "staff", offices: [], mfa: true };
  const kim = { ...sam, sub: "u-kim" };
  assert.equal((await handler(view(await v.pass(sam), { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" } }))).statusCode, 200);
  assert.equal((await handler(view(await v.pass(kim), { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" } }))).statusCode, 404);
  assert.equal(body(await handler(view(await v.pass(sam), { resource: "/v1/calls" }))).items.length, 1);
  assert.equal((await handler(view(await v.pass(sam), { httpMethod: "POST", resource: "/v1/calls/{id}/assign", pathParameters: { id: "call-1" }, body: JSON.stringify({ staffUserId: "u-kim" }) }))).statusCode, 403);
});

test("viewer: responses name SetMo's origin for the browser, and no other origin", async () => {
  const v = await viewerSetup();
  process.env.SETMO_ORIGIN = "https://setmo.example";
  try {
    const token = await v.pass(MANAGER);
    const fromSetmo = await makeViewer(() => v.deps)(view(token, { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" }, headers: { authorization: `Bearer ${token}`, Origin: "https://setmo.example" } }));
    assert.equal(fromSetmo.headers?.["access-control-allow-origin"], "https://setmo.example");
    const fromElsewhere = await makeViewer(() => v.deps)(view(token, { resource: "/v1/calls/{id}", pathParameters: { id: "call-1" }, headers: { authorization: `Bearer ${token}`, Origin: "https://evil.example" } }));
    assert.equal(fromElsewhere.headers?.["access-control-allow-origin"], undefined);
  } finally {
    delete process.env.SETMO_ORIGIN;
  }
});

test("viewer: a manager assigns who took the call (roster-checked, logged)", async () => {
  const v = await viewerSetup();
  const handler = makeViewer(() => v.deps);
  const token = await v.pass(MANAGER);
  assert.equal((await handler(view(token, { httpMethod: "POST", resource: "/v1/calls/{id}/assign", pathParameters: { id: "call-1" }, body: JSON.stringify({ staffUserId: "u-nobody" }) }))).statusCode, 422);
  const r = await handler(view(token, { httpMethod: "POST", resource: "/v1/calls/{id}/assign", pathParameters: { id: "call-1" }, body: JSON.stringify({ staffUserId: "u-kim" }) }));
  assert.equal(r.statusCode, 200);
  assert.deepEqual(body(r).call.staff, { userId: "u-kim", firstName: "Kim", how: "manual" });
  assert.equal((v.audits[v.audits.length - 1] as { action: string }).action, "assign");
});

// ---------------- processor ----------------
test("processor: a processed call's inbox copy is deleted; a failure is retried for that message only", async () => {
  const deleted: string[] = [];
  const raw: RawCall = { meta: { callId: "call-1", customerId: "cust-1", officeId: "off-1", source: "api", externalId: "e1", receivedAt: "2026-12-04T15:00:00Z", startedAt: null, durationSeconds: 30, direction: "inbound" }, turns: [{ speaker: "staff", text: "hi" }] };
  const deps: ProcessorDeps = {
    store: { async getRecord() { return null; }, async getSettings() { return SETTINGS; }, async getRoster() { return []; }, async gradedThisMonth() { return 0; }, async save() {}, async addGraded() {} },
    inbox: { async get(key) { if (key.includes("broken")) throw Object.assign(new Error("NoSuchKey: calls/cust-1/broken.json"), { name: "NoSuchKey" }); return raw; }, async delete(key) { deleted.push(key); } },
    model: { async structured() { throw new Error("no model calls expected for a filtered call"); } },
    detector: { async detect() { return []; } },
  };
  const res = await makeProcessor(() => deps)({
    Records: [
      { messageId: "m1", body: JSON.stringify({ customerId: "cust-1", callId: "call-1", inboxKey: "calls/cust-1/call-1.json" }) },
      { messageId: "m2", body: JSON.stringify({ customerId: "cust-1", callId: "call-2", inboxKey: "calls/cust-1/broken.json" }) },
    ],
  } as never);
  assert.deepEqual(deleted, ["calls/cust-1/call-1.json"]); // 30 s call: filtered as too short, inbox copy deleted
  assert.deepEqual(res.batchItemFailures, [{ itemIdentifier: "m2" }]);
});

test("processor: a message delivered twice isn't graded, counted or added to anyone's numbers again", async () => {
  let saved = 0;
  const deleted: string[] = [];
  const deps: ProcessorDeps = {
    store: { async getRecord(id) { return id === "call-1" ? ({ callId: "call-1" } as never) : null; }, async getSettings() { return SETTINGS; }, async getRoster() { return []; }, async gradedThisMonth() { return 0; }, async save() { saved++; }, async addGraded() { saved++; } },
    inbox: { async get() { throw new Error("the inbox shouldn't be read for a processed call"); }, async delete(key) { deleted.push(key); } },
    model: { async structured() { throw new Error("no model calls expected"); } },
    detector: { async detect() { return []; } },
  };
  const res = await makeProcessor(() => deps)({ Records: [{ messageId: "m1", body: JSON.stringify({ customerId: "cust-1", callId: "call-1", inboxKey: "calls/cust-1/call-1.json" }) }] } as never);
  assert.deepEqual(res.batchItemFailures, []);
  assert.equal(saved, 0);
  assert.deepEqual(deleted, ["calls/cust-1/call-1.json"]);
});

// ---------------- notifier ----------------
test("notifier: daily totals per staff member, shared skills only, in whole-day messages that cover the window", () => {
  const totals: StaffDayTotal[] = [
    { day: "2026-12-03", officeId: "off-1", staffUserId: "u-sam", graded: 2, overallSum: 8, skillSums: { rapport: 9, closing: 7, discovery: 6 } },
    { day: "2026-12-03", officeId: "off-1", staffUserId: null, graded: 1, overallSum: 3, skillSums: { rapport: 3 } },
    { day: "2026-12-04", officeId: "off-1", staffUserId: "u-kim", graded: 0, overallSum: 0, skillSums: {} }, // every call moved away
    { day: "2026-12-04", officeId: "off-1", staffUserId: "u-sam", graded: 1, overallSum: 4.1, skillSums: { rapport: 4 } },
  ];
  const one = numberMessages("cust-1", totals, "2026-12-01", "2026-12-04");
  assert.equal(one.length, 1);
  assert.deepEqual(one[0], {
    customerId: "cust-1", from: "2026-12-01", to: "2026-12-04",
    rows: [
      { day: "2026-12-03", officeId: "off-1", staffUserId: "u-sam", graded: 2, overallSum: 8, skillSums: { rapport: 9, closing: 7 } }, // "discovery" is implant-only: dropped
      { day: "2026-12-03", officeId: "off-1", staffUserId: null, graded: 1, overallSum: 3, skillSums: { rapport: 3 } },
      { day: "2026-12-04", officeId: "off-1", staffUserId: "u-sam", graded: 1, overallSum: 4.1, skillSums: { rapport: 4 } },
    ],
  });
  // Split by whole days; together the messages cover every day, empty ones included.
  const split = numberMessages("cust-1", totals, "2026-12-01", "2026-12-04", 2);
  assert.deepEqual(split.map((m) => [m.from, m.to, m.rows.length]), [["2026-12-01", "2026-12-03", 2], ["2026-12-04", "2026-12-04", 1]]);
  assert.deepEqual(numberMessages("cust-1", [], "2026-12-01", "2026-12-04").map((m) => [m.from, m.to, m.rows.length]), [["2026-12-01", "2026-12-04", 0]]);
});

test("notifier: signed, the last 62 days, re-sent in full each run (nothing to lose on a failed send)", async () => {
  const posts: { url: string; init: RequestInit }[] = [];
  let asked: string[] = [];
  const run = (status: number) =>
    makeNotifier(() => ({
      store: {
        async customersWithSettings() { return ["cust-1"]; },
        async staffTotals(_c, from, to) { asked = [from, to]; return [{ day: "2026-12-04", officeId: "off-1", staffUserId: "u-sam", graded: 1, overallSum: 3.6, skillSums: { rapport: 4 } }]; },
      },
      secret: async () => "numbers-secret",
      url: "https://setmo.example/api/realcalls/numbers",
      fetch: (async (url: string, init: RequestInit) => { posts.push({ url, init }); return new Response("{}", { status }); }) as unknown as typeof fetch,
      now: () => new Date("2026-12-04T16:00:00Z"),
    }))();
  await run(503);
  await run(200);
  assert.deepEqual(asked, [addDays("2026-12-04", -(WINDOW_DAYS - 1)), "2026-12-04"]);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].init.body, posts[1].init.body); // the same message again
  const sentBody = String(posts[1].init.body);
  assert.ok(!/call-|disposition|IMPLANT|T\d\d:/.test(sentBody), sentBody); // no call ids, outcomes, call types or times
  const h = posts[1].init.headers as Record<string, string>;
  assert.equal(h["x-setmo-signature"], signRequest("numbers-secret", h["x-setmo-timestamp"], "POST", "/api/realcalls/numbers", sentBody));
});
