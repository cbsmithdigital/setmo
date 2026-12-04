// The box's DynamoDB store. Item layout (docs/ARCHITECTURE.md, "Data"):
//   Calls table
//     CALL#<id> / RECORD           the call record (no call words); indexed by office and staff
//     CALL#<id> / TRANSCRIPT       the masked transcript (expires with the keep window)
//     CUST#<id> / SETTINGS         settings synced from SetMo
//     CUST#<id> / STAFF#<userId>   the roster
//     CUST#<id> / COUNT#<month>    graded calls this month
//     CUST#<id> / HOOK#<source>    a webhook secret's hash
//     APIKEY#<sha256> / KEY        an integrator API key's hash → customer
//     SEEN#<cust>#<source>#<ext>   de-duplication of source ids (90 days)
//     OUTBOX#<cust> / <time>#<id>  staff-level numbers waiting for SetMo
//   Keys table:  CALL#<id> / KEY   the mask key, sealed (KMS envelope)
//   Audit table: CALL#<id> / VIEW#<time>#<userId>   every view and assignment (6 years)
import { GetCommand, PutCommand, QueryCommand, UpdateCommand, DeleteCommand, TransactWriteCommand, BatchWriteCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import type { MaskKey, Turn } from "../mask/types";
import type { CallRecord, CallStore, CustomerSettings, StaffMatch, StaffMember } from "../pipeline/types";
import type { Sealer, Sealed } from "./envelope";

type Cmd = GetCommand | PutCommand | QueryCommand | UpdateCommand | DeleteCommand | TransactWriteCommand | BatchWriteCommand | ScanCommand;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DocLike = { send(command: Cmd): Promise<any> };
export type Tables = { calls: string; keys: string; audit: string };

const epoch = (d: Date) => Math.floor(d.getTime() / 1000);
const DAY = 86_400_000;

export type AuditEntry = { callId: string; customerId: string; userId: string; role: string; action: "view" | "assign"; at?: Date; detail?: Record<string, string | number | boolean | null> };
export type OutboxItem = { customerId: string; sk: string; callId: string; officeId: string | null; staffUserId: string | null; skills: Record<string, number>; overall: number };

export class DynamoStore implements CallStore {
  constructor(private doc: DocLike, private t: Tables, private sealer: Sealer) {}

  // ---- the pipeline's needs ----
  async gradedThisMonth(customerId: string, month: string): Promise<number> {
    const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `CUST#${customerId}`, sk: `COUNT#${month}` } }));
    return Number(r.Item?.graded ?? 0);
  }

  async addGraded(customerId: string, month: string): Promise<void> {
    await this.doc.send(new UpdateCommand({ TableName: this.t.calls, Key: { pk: `CUST#${customerId}`, sk: `COUNT#${month}` }, UpdateExpression: "ADD graded :one", ExpressionAttributeValues: { ":one": 1 } }));
  }

  async save(record: CallRecord, priv?: { transcript: Turn[]; key: MaskKey; expiresAt: Date }): Promise<void> {
    const recordItem = { TableName: this.t.calls, Item: this.recordItem(record) };
    if (!priv) {
      await this.doc.send(new PutCommand(recordItem));
      return;
    }
    const exp = epoch(priv.expiresAt);
    const sealed = await this.sealer.seal(JSON.stringify(priv.key), { callId: record.callId });
    const items: { Put: { TableName: string; Item: Record<string, unknown> } }[] = [
      { Put: recordItem },
      { Put: { TableName: this.t.calls, Item: { pk: `CALL#${record.callId}`, sk: "TRANSCRIPT", turns: priv.transcript, expiresAtEpoch: exp } } },
      { Put: { TableName: this.t.keys, Item: { pk: `CALL#${record.callId}`, sk: "KEY", sealed, expiresAtEpoch: exp } } },
    ];
    if (record.grade) {
      // Staff-level numbers for SetMo: ids and scores only (no words, outcomes, call types or times).
      const skills = Object.fromEntries(record.grade.skills.map((s) => [s.key, s.score]));
      items.push({
        Put: {
          TableName: this.t.calls,
          Item: { pk: `OUTBOX#${record.customerId}`, sk: `${record.receivedAt}#${record.callId}`, callId: record.callId, officeId: record.officeId, staffUserId: record.staff.userId, skills, overall: record.grade.overall, expiresAtEpoch: epoch(new Date(Date.now() + 14 * DAY)) },
        },
      });
    }
    await this.doc.send(new TransactWriteCommand({ TransactItems: items }));
  }

  private recordItem(r: CallRecord) {
    const sk = `${r.receivedAt}#${r.callId}`;
    return {
      pk: `CALL#${r.callId}`,
      sk: "RECORD",
      gsi1pk: r.officeId ? `OFFICE#${r.officeId}` : `CUST#${r.customerId}#NOOFFICE`,
      gsi1sk: sk,
      ...(r.staff.userId ? { gsi2pk: `STAFF#${r.staff.userId}`, gsi2sk: sk } : {}),
      record: r,
    };
  }

  // ---- settings, roster, credentials (from SetMo's sync) ----
  async getSettings(customerId: string): Promise<CustomerSettings | null> {
    const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `CUST#${customerId}`, sk: "SETTINGS" } }));
    return (r.Item?.settings as CustomerSettings) ?? null;
  }

  async putSettings(settings: CustomerSettings, credentials: { apiKeyHashes: string[]; hookSecretHashes: Record<string, string> }): Promise<void> {
    const prev = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `CUST#${settings.customerId}`, sk: "SETTINGS" } }));
    const oldKeys: string[] = prev.Item?.apiKeyHashes ?? [];
    await this.doc.send(new PutCommand({ TableName: this.t.calls, Item: { pk: `CUST#${settings.customerId}`, sk: "SETTINGS", settings, apiKeyHashes: credentials.apiKeyHashes, updatedAt: new Date().toISOString() } }));
    for (const h of oldKeys.filter((k) => !credentials.apiKeyHashes.includes(k))) await this.doc.send(new DeleteCommand({ TableName: this.t.calls, Key: { pk: `APIKEY#${h}`, sk: "KEY" } }));
    for (const h of credentials.apiKeyHashes) await this.doc.send(new PutCommand({ TableName: this.t.calls, Item: { pk: `APIKEY#${h}`, sk: "KEY", customerId: settings.customerId } }));
    for (const [source, hash] of Object.entries(credentials.hookSecretHashes)) {
      await this.doc.send(new PutCommand({ TableName: this.t.calls, Item: { pk: `CUST#${settings.customerId}`, sk: `HOOK#${source}`, secretHash: hash } }));
    }
  }

  async getRoster(customerId: string): Promise<StaffMember[]> {
    const items = await this.queryAll({ TableName: this.t.calls, KeyConditionExpression: "pk = :pk AND begins_with(sk, :s)", ExpressionAttributeValues: { ":pk": `CUST#${customerId}`, ":s": "STAFF#" } });
    return items.map((i) => i.staff as StaffMember);
  }

  async replaceRoster(customerId: string, staff: StaffMember[]): Promise<void> {
    const current = await this.getRoster(customerId);
    const keep = new Set(staff.map((s) => s.userId));
    const writes = [
      ...current.filter((s) => !keep.has(s.userId)).map((s) => ({ DeleteRequest: { Key: { pk: `CUST#${customerId}`, sk: `STAFF#${s.userId}` } } })),
      ...staff.map((s) => ({ PutRequest: { Item: { pk: `CUST#${customerId}`, sk: `STAFF#${s.userId}`, staff: s } } })),
    ];
    for (let i = 0; i < writes.length; i += 25) await this.doc.send(new BatchWriteCommand({ RequestItems: { [this.t.calls]: writes.slice(i, i + 25) } }));
  }

  async customerForApiKey(keyHash: string): Promise<string | null> {
    const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `APIKEY#${keyHash}`, sk: "KEY" } }));
    return (r.Item?.customerId as string) ?? null;
  }

  async hookSecretHash(customerId: string, source: string): Promise<string | null> {
    const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `CUST#${customerId}`, sk: `HOOK#${source}` } }));
    return (r.Item?.secretHash as string) ?? null;
  }

  /** Claims a source's call id. "seen" (with the first call id) when it already came in. */
  async claimExternalId(customerId: string, source: string, externalId: string, callId: string): Promise<{ status: "new" } | { status: "seen"; callId: string }> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.t.calls,
          Item: { pk: `SEEN#${customerId}#${source}#${externalId}`, sk: "SEEN", callId, expiresAtEpoch: epoch(new Date(Date.now() + 90 * DAY)) },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return { status: "new" };
    } catch (e) {
      if ((e as { name?: string }).name !== "ConditionalCheckFailedException") throw e;
      const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `SEEN#${customerId}#${source}#${externalId}`, sk: "SEEN" } }));
      return { status: "seen", callId: String(r.Item?.callId ?? "") };
    }
  }

  /** Gives a source's call id back when intake couldn't finish, so the source's retry isn't taken for a duplicate. */
  async releaseExternalId(customerId: string, source: string, externalId: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.t.calls, Key: { pk: `SEEN#${customerId}#${source}#${externalId}`, sk: "SEEN" } }));
  }

  // ---- the viewer's needs ----
  async getRecord(callId: string): Promise<CallRecord | null> {
    const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `CALL#${callId}`, sk: "RECORD" } }));
    return (r.Item?.record as CallRecord) ?? null;
  }

  /** The masked transcript, or null once it's past its keep window (even before TTL deletes it). */
  async getTranscript(callId: string, now = new Date()): Promise<Turn[] | null> {
    const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `CALL#${callId}`, sk: "TRANSCRIPT" } }));
    if (!r.Item || Number(r.Item.expiresAtEpoch) <= epoch(now)) return null;
    return r.Item.turns as Turn[];
  }

  async getKey(callId: string, now = new Date()): Promise<MaskKey | null> {
    const r = await this.doc.send(new GetCommand({ TableName: this.t.keys, Key: { pk: `CALL#${callId}`, sk: "KEY" } }));
    if (!r.Item || Number(r.Item.expiresAtEpoch) <= epoch(now)) return null;
    return JSON.parse(await this.sealer.open(r.Item.sealed as Sealed, { callId })) as MaskKey;
  }

  async list(index: "byOffice" | "byStaff", id: string, opts: { limit?: number; cursor?: string } = {}): Promise<{ items: CallRecord[]; cursor: string | null }> {
    const pk = index === "byOffice" ? "gsi1pk" : "gsi2pk";
    const r = await this.doc.send(
      new QueryCommand({
        TableName: this.t.calls,
        IndexName: index,
        KeyConditionExpression: `${pk} = :pk`,
        ExpressionAttributeValues: { ":pk": index === "byOffice" ? `OFFICE#${id}` : `STAFF#${id}` },
        ScanIndexForward: false,
        Limit: Math.min(100, opts.limit ?? 50),
        ...(opts.cursor ? { ExclusiveStartKey: JSON.parse(Buffer.from(opts.cursor, "base64url").toString("utf8")) } : {}),
      }),
    );
    return {
      items: (r.Items ?? []).map((i: { record: CallRecord }) => i.record),
      cursor: r.LastEvaluatedKey ? Buffer.from(JSON.stringify(r.LastEvaluatedKey)).toString("base64url") : null,
    };
  }

  async assignStaff(record: CallRecord, staff: StaffMatch): Promise<CallRecord> {
    const updated: CallRecord = { ...record, staff };
    await this.doc.send(new PutCommand({ TableName: this.t.calls, Item: this.recordItem(updated) }));
    return updated;
  }

  async audit(e: AuditEntry): Promise<void> {
    const at = e.at ?? new Date();
    await this.doc.send(
      new PutCommand({
        TableName: this.t.audit,
        Item: { pk: `CALL#${e.callId}`, sk: `${e.action.toUpperCase()}#${at.toISOString()}#${e.userId}`, customerId: e.customerId, userId: e.userId, role: e.role, action: e.action, at: at.toISOString(), detail: e.detail ?? null, expiresAtEpoch: epoch(new Date(at.getTime() + (6 * 365 + 2) * DAY)) },
      }),
    );
  }

  // ---- numbers to SetMo ----
  async customersWithSettings(): Promise<string[]> {
    const out: string[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.doc.send(new ScanCommand({ TableName: this.t.calls, FilterExpression: "sk = :s", ExpressionAttributeValues: { ":s": "SETTINGS" }, ProjectionExpression: "pk", ExclusiveStartKey: start }));
      for (const i of r.Items ?? []) out.push(String(i.pk).slice("CUST#".length));
      start = r.LastEvaluatedKey;
    } while (start);
    return out;
  }

  async outbox(customerId: string): Promise<OutboxItem[]> {
    const items = await this.queryAll({ TableName: this.t.calls, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": `OUTBOX#${customerId}` } });
    return items.map((i) => ({ customerId, sk: String(i.sk), callId: String(i.callId), officeId: (i.officeId as string) ?? null, staffUserId: (i.staffUserId as string) ?? null, skills: i.skills as Record<string, number>, overall: Number(i.overall) }));
  }

  async clearOutbox(items: OutboxItem[]): Promise<void> {
    const writes = items.map((i) => ({ DeleteRequest: { Key: { pk: `OUTBOX#${i.customerId}`, sk: i.sk } } }));
    for (let k = 0; k < writes.length; k += 25) await this.doc.send(new BatchWriteCommand({ RequestItems: { [this.t.calls]: writes.slice(k, k + 25) } }));
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async queryAll(input: ConstructorParameters<typeof QueryCommand>[0]): Promise<Record<string, any>[]> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out: Record<string, any>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.doc.send(new QueryCommand({ ...input, ExclusiveStartKey: start }));
      out.push(...(r.Items ?? []));
      start = r.LastEvaluatedKey;
    } while (start);
    return out;
  }
}
