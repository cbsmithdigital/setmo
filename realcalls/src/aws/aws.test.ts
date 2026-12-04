// AWS adapters against stand-in clients (no AWS account, no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DecryptCommand, GenerateDataKeyCommand } from "@aws-sdk/client-kms";
import { DetectPiiEntitiesCommand } from "@aws-sdk/client-comprehend";
import { GetCommand, PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { kmsSealer } from "./envelope";
import { chunkText, comprehendDetector } from "./comprehend";
import { DynamoStore, type DocLike } from "./store";
import type { CallRecord } from "../pipeline/types";
import type { MaskKey } from "../mask/types";

/** A stand-in KMS: data keys are "encrypted" by tagging them with the context, and refused under any other context. */
function fakeKms() {
  return {
    async send(cmd: GenerateDataKeyCommand | DecryptCommand) {
      if (cmd instanceof GenerateDataKeyCommand) {
        const key = randomBytes(32);
        const ctx = Buffer.from(JSON.stringify(cmd.input.EncryptionContext));
        return { Plaintext: new Uint8Array(key), CiphertextBlob: new Uint8Array(Buffer.concat([Buffer.from([ctx.length]), ctx, key])) };
      }
      const blob = Buffer.from(cmd.input.CiphertextBlob as Uint8Array);
      const ctx = blob.subarray(1, 1 + blob[0]).toString();
      if (ctx !== JSON.stringify(cmd.input.EncryptionContext)) throw Object.assign(new Error("InvalidCiphertextException"), { name: "InvalidCiphertextException" });
      return { Plaintext: new Uint8Array(blob.subarray(1 + blob[0])) };
    },
  };
}

test("mask keys are sealed with a one-time data key and only open for the same call", async () => {
  const sealer = kmsSealer(fakeKms(), "alias/realcalls/mask-keys");
  const secret = JSON.stringify({ labels: { "[CALLER]": { kind: "CALLER", value: "Maria" } } });
  const sealed = await sealer.seal(secret, { callId: "call-1" });
  assert.ok(!sealed.ciphertext.includes("Maria") && !Buffer.from(sealed.ciphertext, "base64").toString().includes("Maria"));
  assert.equal(await sealer.open(sealed, { callId: "call-1" }), secret);
  await assert.rejects(sealer.open(sealed, { callId: "call-2" }));
  const tampered = { ...sealed, ciphertext: Buffer.from("x" + Buffer.from(sealed.ciphertext, "base64").toString("binary"), "binary").toString("base64") };
  await assert.rejects(sealer.open(tampered, { callId: "call-1" }));
});

test("long transcripts go to Comprehend in chunks under its limit, with offsets mapped back", async () => {
  const line = "Staff: thanks for calling, how can I help you today?\n";
  const text = line.repeat(400); // ~21 KB
  const chunks = chunkText(text, 5000);
  assert.ok(chunks.length > 4);
  assert.equal(chunks.map((c) => c.text).join(""), text);
  assert.ok(chunks.every((c) => Buffer.byteLength(c.text) <= 5000 && (c.text.endsWith("\n") || c === chunks[chunks.length - 1])));

  const calls: string[] = [];
  const client = {
    async send(cmd: DetectPiiEntitiesCommand) {
      calls.push(cmd.input.LanguageCode!);
      const t = cmd.input.Text!;
      const i = t.indexOf("Carlos");
      return { Entities: i >= 0 ? [{ Type: "NAME" as const, Score: 0.98, BeginOffset: [...t.slice(0, i)].length, EndOffset: [...t.slice(0, i)].length + 6 }] : [] };
    },
  };
  const withName = "x".repeat(4990) + "\n😀 my husband Carlos called\n";
  const found = await comprehendDetector(client, { maxBytes: 5000 }).detect(withName, "es");
  assert.equal(found.length, 1);
  assert.equal(withName.slice(found[0].start, found[0].end), "Carlos"); // emoji before it: code points vs UTF-16 handled
  assert.ok(calls.every((l) => l === "es"));
});

/** A stand-in DynamoDB document client that records commands and answers gets from a map. */
function fakeDoc(items: Record<string, Record<string, unknown>> = {}) {
  const sent: { name: string; input: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const doc: DocLike = {
    async send(cmd) {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd instanceof GetCommand) {
        const k = cmd.input.Key as { pk: string; sk: string };
        return { Item: items[`${cmd.input.TableName}|${k.pk}|${k.sk}`] };
      }
      if (cmd instanceof PutCommand && cmd.input.ConditionExpression) {
        const it = cmd.input.Item as { pk: string; sk: string };
        const key = `${cmd.input.TableName}|${it.pk}|${it.sk}`;
        if (items[key]) throw Object.assign(new Error("exists"), { name: "ConditionalCheckFailedException" });
        items[key] = it;
      }
      return {};
    },
  };
  return { doc, sent, items };
}

const RECORD: CallRecord = {
  callId: "call-1", customerId: "cust-1", officeId: "off-1", source: "api", externalId: "e1", receivedAt: "2026-12-04T15:00:00.000Z",
  startedAt: null, durationSeconds: 200, direction: "inbound", status: "graded", staff: { userId: "u-sam", firstName: "Sam", how: "greeting" }, usage: [],
  grade: { rubricId: "implant.v1", service: "IMPLANT", overall: 4.1, booked: true, skills: [{ key: "rapport", name: "Rapport", tier: "universal", score: 4.2, reasoning: "Warm with [CALLER]." }], wins: [], misses: [], phrases: [], coaching: null, nextScenario: null, narrative: null, outcome: { disposition: "booked", leadStates: [], primaryBlocker: "none", bookedQuality: null, recoverable: true, nextAction: null, transcriptQuality: "good" } },
};
const KEY: MaskKey = { version: 1, labels: { "[CALLER]": { kind: "CALLER", value: "Maria" } }, originals: [["Maria Gonzalez"]] };
const TABLES = { calls: "Calls", keys: "Keys", audit: "Audit" };

test("a graded call is written in one transaction: record, masked transcript, sealed key (its own table), staff numbers", async () => {
  const f = fakeDoc();
  const store = new DynamoStore(f.doc, TABLES, kmsSealer(fakeKms(), "k"));
  await store.save(RECORD, { transcript: [{ speaker: "caller", text: "I'm [CALLER]." }], key: KEY, expiresAt: new Date("2027-01-03T15:00:00Z") });
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].name, "TransactWriteCommand");
  const puts = (f.sent[0].input as TransactWriteCommand["input"]).TransactItems!.map((t) => t.Put!);
  assert.deepEqual(puts.map((p) => `${p.TableName}:${(p.Item as { sk: string }).sk}`), ["Calls:RECORD", "Calls:TRANSCRIPT", "Keys:KEY", `Calls:${RECORD.receivedAt}#call-1`]);
  assert.equal(puts[0].Item!.gsi1pk, "OFFICE#off-1");
  assert.equal(puts[0].Item!.gsi2pk, "STAFF#u-sam");
  assert.equal(puts[1].Item!.expiresAtEpoch, Math.floor(Date.parse("2027-01-03T15:00:00Z") / 1000));
  const everythingButTheKey = JSON.stringify([puts[0], puts[1], puts[3]]);
  assert.ok(!everythingButTheKey.includes("Maria") && !JSON.stringify(puts[2]).includes("Maria"), "a real value was written in the clear");
  assert.deepEqual(puts[3].Item!.skills, { rapport: 4.2 });
});

test("past the keep window the transcript and key read as gone, even before TTL deletes them", async () => {
  const exp = Math.floor(Date.parse("2027-01-03T15:00:00Z") / 1000);
  const f = fakeDoc({ "Calls|CALL#call-1|TRANSCRIPT": { turns: [{ speaker: "caller", text: "hi" }], expiresAtEpoch: exp } });
  const store = new DynamoStore(f.doc, TABLES, kmsSealer(fakeKms(), "k"));
  assert.ok(await store.getTranscript("call-1", new Date("2027-01-03T14:59:00Z")));
  assert.equal(await store.getTranscript("call-1", new Date("2027-01-03T15:00:01Z")), null);
});

test("a source's call id is claimed once; a repeat gets the first call's id", async () => {
  const f = fakeDoc();
  const store = new DynamoStore(f.doc, TABLES, kmsSealer(fakeKms(), "k"));
  assert.deepEqual(await store.claimExternalId("cust-1", "ghl", "abc", "call-1"), { status: "new" });
  assert.deepEqual(await store.claimExternalId("cust-1", "ghl", "abc", "call-2"), { status: "seen", callId: "call-1" });
});
