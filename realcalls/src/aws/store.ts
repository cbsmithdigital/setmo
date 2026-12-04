// The box's DynamoDB store. Item layout (docs/ARCHITECTURE.md, "Data"):
//   Calls table
//     CALL#<id> / RECORD           the call record (no call words); indexed by office and staff
//     CALL#<id> / TRANSCRIPT       the masked transcript (expires with the keep window)
//     CUST#<id> / SETTINGS         settings synced from SetMo
//     CUST#<id> / STAFF#<userId>   the roster
//     CUST#<id> / COUNT#<month>    graded calls this month
//     CUST#<id> / HOOK#<source>    a webhook secret's hash
//     CUST#<id> / CRED#<source>    a phone system's API key (CallRail), sealed with
//                                  its own KMS key, plus the last check's result
//     CUST#<id> / CURSOR#<source>  where the next check of that source starts
//     APIKEY#<sha256> / KEY        an integrator API key's hash → customer
//     SEEN#<cust>#<source>#<ext>   de-duplication of source ids (90 days)
//     TOTALS#<cust> / <day>#<office>#<staff>   a staff member's graded calls that day and
//                                  their score sums, shared skills only (sent to SetMo)
//   Keys table:  CALL#<id> / KEY   the mask key, sealed (KMS envelope)
//   Audit table: CALL#<id> / VIEW#<time>#<userId>   every view and assignment (6 years)
import { GetCommand, PutCommand, QueryCommand, UpdateCommand, DeleteCommand, TransactWriteCommand, BatchWriteCommand, ScanCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { SHARED_SKILL_KEYS } from "../grade/rubrics";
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
/** One staff member's graded real calls on one day at one office (staffUserId null:
 *  not matched to anyone yet), with the sums of their scores. Sums, not averages,
 *  so a call can be moved to someone else later. Shared skills only. */
export type StaffDayTotal = { day: string; officeId: string | null; staffUserId: string | null; graded: number; overallSum: number; skillSums: Record<string, number> };
type TransactItem = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];
const NONE = "-";
/** Totals stay well past the 62 days SetMo is sent, so a late reassignment finds them. */
const TOTALS_KEEP_DAYS = 120;

/** A pulled source's connection, without its key: what SetMo's setup screen shows. */
export type SourceStatus = { accountId: string; last4: string; connectedAt: string; lastRunAt: string | null; lastStatus: string | null; lastCounts: Record<string, number> | null };

export class DynamoStore implements CallStore {
  /** `creds` seals phone-system API keys (its own KMS key, apart from mask keys). */
  constructor(private doc: DocLike, private t: Tables, private sealer: Sealer, private creds?: Sealer) {}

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
    const items: TransactItem[] = [{ Put: recordItem }];
    if (priv) {
      const exp = epoch(priv.expiresAt);
      const sealed = await this.sealer.seal(JSON.stringify(priv.key), { callId: record.callId });
      items.push(
        { Put: { TableName: this.t.calls, Item: { pk: `CALL#${record.callId}`, sk: "TRANSCRIPT", turns: priv.transcript, expiresAtEpoch: exp } } },
        { Put: { TableName: this.t.keys, Item: { pk: `CALL#${record.callId}`, sk: "KEY", sealed, expiresAtEpoch: exp } } },
      );
    }
    // SetMo's numbers: the staff member's day, in the same transaction as the record.
    if (record.grade) items.push({ Update: this.totalsUpdate(record, record.staff.userId, 1) });
    if (items.length === 1) {
      await this.doc.send(new PutCommand(recordItem));
      return;
    }
    await this.doc.send(new TransactWriteCommand({ TransactItems: items }));
  }

  /** Adds a graded call to a staff member's day (sign 1) or takes it off (-1).
   *  The day is the call's (UTC); SetMo gets days, never times. */
  private totalsUpdate(record: CallRecord, staffUserId: string | null, sign: 1 | -1) {
    const g = record.grade!;
    const day = record.receivedAt.slice(0, 10);
    const names: Record<string, string> = { "#day": "day" }; // DAY is a reserved word
    const values: Record<string, unknown> = { ":n": sign, ":o": sign * g.overall, ":day": day, ":office": record.officeId, ":staff": staffUserId, ":exp": epoch(new Date(Date.parse(day) + TOTALS_KEEP_DAYS * DAY)) };
    const adds = ["graded :n", "overallSum :o"];
    g.skills
      .filter((s) => SHARED_SKILL_KEYS.includes(s.key))
      .forEach((s, i) => {
        names[`#s${i}`] = `skill_${s.key}`;
        values[`:s${i}`] = sign * s.score;
        adds.push(`#s${i} :s${i}`);
      });
    return {
      TableName: this.t.calls,
      Key: { pk: `TOTALS#${record.customerId}`, sk: `${day}#${record.officeId ?? NONE}#${staffUserId ?? NONE}` },
      UpdateExpression: `ADD ${adds.join(", ")} SET #day = :day, officeId = :office, staffUserId = :staff, expiresAtEpoch = :exp`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    };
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

  /** A manager says who took the call. A graded call's numbers move with it, in
   *  the same transaction, so SetMo's totals follow on the next send. */
  async assignStaff(record: CallRecord, staff: StaffMatch): Promise<CallRecord> {
    const updated: CallRecord = { ...record, staff };
    const put = { TableName: this.t.calls, Item: this.recordItem(updated) };
    if (!record.grade || record.staff.userId === staff.userId) {
      await this.doc.send(new PutCommand(put));
      return updated;
    }
    await this.doc.send(
      new TransactWriteCommand({ TransactItems: [{ Put: put }, { Update: this.totalsUpdate(record, record.staff.userId, -1) }, { Update: this.totalsUpdate(record, staff.userId, 1) }] }),
    );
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

  // ---- pulled sources (CallRail) ----
  async putSourceCredential(customerId: string, source: string, cred: { accountId: string; apiKey: string }, now = new Date()): Promise<void> {
    if (!this.creds) throw new Error("No sealer for source credentials");
    const sealed = await this.creds.seal(JSON.stringify(cred), { customerId, source });
    await this.doc.send(
      new PutCommand({ TableName: this.t.calls, Item: { pk: `CUST#${customerId}`, sk: `CRED#${source}`, sealed, accountId: cred.accountId, last4: cred.apiKey.slice(-4), connectedAt: now.toISOString() } }),
    );
  }

  async getSourceCredential(customerId: string, source: string): Promise<{ accountId: string; apiKey: string } | null> {
    if (!this.creds) throw new Error("No sealer for source credentials");
    const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `CUST#${customerId}`, sk: `CRED#${source}` } }));
    if (!r.Item?.sealed) return null;
    return JSON.parse(await this.creds.open(r.Item.sealed as Sealed, { customerId, source })) as { accountId: string; apiKey: string };
  }

  async sourceStatus(customerId: string, source: string): Promise<SourceStatus | null> {
    const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `CUST#${customerId}`, sk: `CRED#${source}` } }));
    const i = r.Item;
    if (!i) return null;
    return { accountId: String(i.accountId), last4: String(i.last4), connectedAt: String(i.connectedAt), lastRunAt: (i.lastRunAt as string) ?? null, lastStatus: (i.lastStatus as string) ?? null, lastCounts: (i.lastCounts as Record<string, number>) ?? null };
  }

  /** The last check's outcome, on the connection (never creates one that was removed meanwhile). */
  async setSourceStatus(customerId: string, source: string, status: { at: string; status: string; counts: Record<string, number> }): Promise<void> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.t.calls,
          Key: { pk: `CUST#${customerId}`, sk: `CRED#${source}` },
          UpdateExpression: "SET lastRunAt = :at, lastStatus = :s, lastCounts = :c",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":at": status.at, ":s": status.status, ":c": status.counts },
        }),
      );
    } catch (e) {
      if ((e as { name?: string }).name !== "ConditionalCheckFailedException") throw e;
    }
  }

  async deleteSourceCredential(customerId: string, source: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.t.calls, Key: { pk: `CUST#${customerId}`, sk: `CRED#${source}` } }));
    await this.doc.send(new DeleteCommand({ TableName: this.t.calls, Key: { pk: `CUST#${customerId}`, sk: `CURSOR#${source}` } }));
  }

  async customersWithSource(source: string): Promise<string[]> {
    const out: string[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.doc.send(new ScanCommand({ TableName: this.t.calls, FilterExpression: "sk = :s", ExpressionAttributeValues: { ":s": `CRED#${source}` }, ProjectionExpression: "pk", ExclusiveStartKey: start }));
      for (const i of r.Items ?? []) out.push(String(i.pk).slice("CUST#".length));
      start = r.LastEvaluatedKey;
    } while (start);
    return out;
  }

  async getCursor(customerId: string, source: string): Promise<string | null> {
    const r = await this.doc.send(new GetCommand({ TableName: this.t.calls, Key: { pk: `CUST#${customerId}`, sk: `CURSOR#${source}` } }));
    return (r.Item?.at as string) ?? null;
  }

  async setCursor(customerId: string, source: string, at: string): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.t.calls, Item: { pk: `CUST#${customerId}`, sk: `CURSOR#${source}`, at } }));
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

  /** A customer's staff totals for the days from `fromDay` to `toDay` (YYYY-MM-DD, inclusive). */
  async staffTotals(customerId: string, fromDay: string, toDay: string): Promise<StaffDayTotal[]> {
    const items = await this.queryAll({
      TableName: this.t.calls,
      KeyConditionExpression: "pk = :pk AND sk BETWEEN :a AND :b",
      ExpressionAttributeValues: { ":pk": `TOTALS#${customerId}`, ":a": fromDay, ":b": `${toDay}~` },
    });
    return items.map((i) => ({
      day: String(i.day),
      officeId: (i.officeId as string) ?? null,
      staffUserId: (i.staffUserId as string) ?? null,
      graded: Number(i.graded ?? 0),
      overallSum: Number(i.overallSum ?? 0),
      skillSums: Object.fromEntries(SHARED_SKILL_KEYS.filter((k) => typeof i[`skill_${k}`] === "number").map((k) => [k, Number(i[`skill_${k}`])])),
    }));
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
