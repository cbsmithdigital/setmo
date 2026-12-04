// Call intake: POST /v1/calls (the Calls API), POST /hooks/{source}/{customerId}
// (GHL), POST /v1/uploads (recordings). CallRail calls are pulled on a schedule
// instead (handlers/callrail.ts), through the same office and de-dupe steps.
//
// Every path: authenticate → BAA gate (nothing is stored for a customer without
// one) → work out the office → de-duplicate on the source's id → write the raw
// call to the inbox → queue its ids. If a step after the de-dupe claim fails,
// the claim is released so the source's retry isn't taken for a duplicate.
import { createHash, randomUUID } from "node:crypto";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { z } from "zod";
import type { CallerDetails, Turn } from "../mask/types";
import type { CallMeta, CustomerSettings, Direction, Source } from "../pipeline/types";
import { lineKey } from "../pipeline/rules";
import { inboxKey, pendingKey, type Inbox } from "../aws/inbox";
import { AUDIO_TYPES, recordingKey } from "../aws/transcribe";
import type { Queue } from "../aws/queue";
import { awsDeps } from "../aws/deps";
import { bearer, errorName, header, json, log, notBuilt, safeEqual, sha256hex } from "./shared";

export type IntakeDeps = {
  store: {
    getSettings(customerId: string): Promise<CustomerSettings | null>;
    customerForApiKey(keyHash: string): Promise<string | null>;
    hookSecretHash(customerId: string, source: string): Promise<string | null>;
    claimExternalId(customerId: string, source: string, externalId: string, callId: string): Promise<{ status: "new" } | { status: "seen"; callId: string }>;
    releaseExternalId(customerId: string, source: string, externalId: string): Promise<void>;
  };
  inbox: Pick<Inbox, "put" | "putJson">;
  queue: Pick<Queue, "send">;
  /** A presigned PUT for a recording (5 minutes). */
  presign: (key: string, contentType: string) => Promise<string>;
  now?: () => Date;
};

const TurnBody = z.object({ speaker: z.string().min(1).max(40), text: z.string().max(20_000), start: z.number().optional(), end: z.number().optional() });
const CallerBody = z.object({ name: z.string().max(200).optional(), firstName: z.string().max(100).optional(), lastName: z.string().max(100).optional(), phone: z.string().max(40).optional(), email: z.string().max(200).optional() });
const CallBody = z.object({
  externalId: z.string().min(1).max(200),
  officeId: z.string().max(100).optional(),
  direction: z.enum(["inbound", "outbound", "unknown"]).default("unknown"),
  startedAt: z.string().max(40).optional(),
  durationSeconds: z.number().min(0).max(4 * 3600).optional(),
  practiceLine: z.string().max(40).optional(),
  phoneSystemUserId: z.string().max(200).optional(),
  firstCall: z.boolean().optional(),
  caller: CallerBody.optional(),
  language: z.enum(["en", "es"]).default("en"),
  transcript: z.union([z.array(TurnBody).min(1).max(2000), z.string().min(1).max(200_000)]),
});

type Incoming = {
  externalId: string;
  officeId?: string;
  ghlLocationId?: string | null;
  direction: Direction;
  startedAt?: string | null;
  durationSeconds?: number;
  practiceLine?: string;
  phoneSystemUserId?: string | null;
  firstCall?: boolean;
  caller?: CallerDetails;
  /** Unset for a recording: Transcribe picks English or Spanish. */
  language?: "en" | "es";
  turns: Turn[];
};

const parseJson = (body: string | null): unknown => {
  try {
    return body ? JSON.parse(body) : null;
  } catch {
    return null;
  }
};

/** Call length when the source doesn't say: the last turn's end, else ~150 words a minute. */
export function estimateSeconds(turns: Turn[]): number {
  const ends = turns.map((t) => t.end).filter((e): e is number => typeof e === "number");
  if (ends.length) return Math.round(Math.max(...ends));
  const words = turns.reduce((n, t) => n + t.text.split(/\s+/).filter(Boolean).length, 0);
  return Math.round(words / 2.5);
}

/** Which office a call is for, from what the source tells us. */
export function resolveOffice(
  settings: CustomerSettings,
  input: Pick<Incoming, "officeId" | "ghlLocationId"> & { practiceLine?: string | null; callrailCompanyId?: string | null },
): CustomerSettings["offices"][number] | "unknown" | "ambiguous" {
  if (input.officeId) return settings.offices.find((o) => o.id === input.officeId) ?? "unknown";
  if (input.ghlLocationId) return settings.offices.find((o) => o.ghlLocationId === input.ghlLocationId) ?? "unknown";
  if (input.callrailCompanyId) {
    const byCompany = settings.offices.find((o) => o.callrailCompanyId === input.callrailCompanyId);
    if (byCompany) return byCompany;
  }
  const line = lineKey(input.practiceLine);
  if (line) {
    const byLine = settings.offices.find((o) => (o.lines ?? []).map(lineKey).includes(line));
    if (byLine) return byLine;
  }
  return settings.offices.length === 1 ? settings.offices[0] : "ambiguous";
}

/**
 * The steps every intake path shares: BAA gate, office, de-dupe claim. Then
 * `store` writes the call (inbox + queue, or pending recording + upload link);
 * if it fails, the claim is released so the source's retry isn't a duplicate.
 */
async function admit(
  d: IntakeDeps,
  customerId: string,
  source: Source,
  input: Omit<Incoming, "turns"> & { turns?: Turn[] },
  store: (meta: CallMeta) => Promise<APIGatewayProxyResult>,
): Promise<APIGatewayProxyResult> {
  const settings = await d.store.getSettings(customerId);
  if (!settings?.baaSignedAt || !settings.enabled) return json(403, { error: "Real-call grading isn't turned on for this account" });
  const office = resolveOffice(settings, input);
  if (office === "unknown") return json(422, { error: "That office isn't set up for real calls" });
  if (office === "ambiguous") return json(422, { error: "Say which office this call is for (officeId)" });

  const callId = randomUUID();
  const claim = await d.store.claimExternalId(customerId, source, input.externalId, callId);
  if (claim.status === "seen") return json(200, { callId: claim.callId, duplicate: true });

  try {
    const now = d.now?.() ?? new Date();
    return await store({
      callId,
      customerId,
      officeId: office.id,
      source,
      externalId: input.externalId,
      receivedAt: now.toISOString(),
      startedAt: input.startedAt ?? null,
      durationSeconds: input.durationSeconds ?? (input.turns ? estimateSeconds(input.turns) : 0),
      direction: input.direction,
      practiceLine: input.practiceLine ?? null,
      phoneSystemUserId: input.phoneSystemUserId ?? null,
      firstCall: input.firstCall ?? null,
      caller: input.caller,
      language: input.language,
    });
  } catch (e) {
    await d.store.releaseExternalId(customerId, source, input.externalId).catch(() => undefined);
    throw e;
  }
}

/** A call with its transcript: into the inbox, onto the queue. */
function accept(d: IntakeDeps, customerId: string, source: Source, input: Incoming): Promise<APIGatewayProxyResult> {
  return admit(d, customerId, source, input, async (meta) => {
    const key = inboxKey(customerId, meta.callId);
    await d.inbox.put(key, { meta, turns: input.turns });
    await d.queue.send({ customerId, callId: meta.callId, inboxKey: key });
    log("info", "call accepted", { callId: meta.callId, source });
    return json(202, { callId: meta.callId });
  });
}

const UploadBody = CallBody.omit({ transcript: true }).extend({ contentType: z.string().max(40), language: z.enum(["en", "es"]).optional() });

/** POST /v1/uploads: the call's details now, the recording next (a presigned PUT, 5 minutes). */
async function uploads(d: IntakeDeps, event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const key = bearer(event.headers);
  const customerId = key ? await d.store.customerForApiKey(sha256hex(key)) : null;
  if (!customerId) return json(401, { error: "Missing or unknown API key" });
  const parsed = UploadBody.safeParse(parseJson(event.body));
  if (!parsed.success) return json(422, { error: "Check the fields", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })) });
  const type = AUDIO_TYPES[parsed.data.contentType.toLowerCase()];
  if (!type) return json(422, { error: "Upload an mp3, wav, m4a, ogg, webm or flac recording" });
  return admit(d, customerId, "upload", parsed.data, async (meta) => {
    const recKey = recordingKey(customerId, meta.callId, type.ext);
    await d.inbox.putJson(pendingKey(customerId, meta.callId), { meta, recordingKey: recKey });
    const uploadUrl = await d.presign(recKey, parsed.data.contentType.toLowerCase());
    log("info", "upload ready", { callId: meta.callId });
    return json(200, { callId: meta.callId, uploadUrl, method: "PUT", headers: { "content-type": parsed.data.contentType.toLowerCase() }, expiresIn: 300 });
  });
}

async function callsApi(d: IntakeDeps, event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const key = bearer(event.headers);
  const customerId = key ? await d.store.customerForApiKey(sha256hex(key)) : null;
  if (!customerId) return json(401, { error: "Missing or unknown API key" });
  const parsed = CallBody.safeParse(parseJson(event.body));
  // Issue paths and codes only: zod's messages could echo what was sent.
  if (!parsed.success) return json(422, { error: "Check the fields", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })) });
  const b = parsed.data;
  const turns = typeof b.transcript === "string" ? [{ speaker: "unknown", text: b.transcript }] : b.transcript;
  return accept(d, customerId, "api", { ...b, turns });
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** GHL's workflow push: { location.id, user, contact fields, customData: { transcript, ... } }. */
async function ghlHook(d: IntakeDeps, customerId: string, event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const secret = event.queryStringParameters?.key ?? header(event.headers, "x-setmo-key");
  const hash = await d.store.hookSecretHash(customerId, "ghl");
  if (!secret || !hash || !safeEqual(sha256hex(secret), hash)) return json(403, { error: "Forbidden" });
  const body = (parseJson(event.body) ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const cd = (body.customData ?? {}) as Record<string, unknown>;
  const transcript = str(cd.transcript);
  if (!transcript) return json(422, { error: "No transcript in the payload" });
  const locationId = str(body.location?.id) ?? str(body.location_id) ?? null;
  const contactId = str(body.contact_id) ?? str(body.contactId) ?? "";
  const dir = String(cd.direction ?? cd.call_direction ?? "").toLowerCase();
  return accept(d, customerId, "ghl", {
    externalId: str(cd.message_id) ?? createHash("sha256").update(`${locationId}:${contactId}:${transcript}`).digest("hex"),
    ghlLocationId: locationId,
    direction: dir.startsWith("in") ? "inbound" : dir.startsWith("out") ? "outbound" : "unknown",
    durationSeconds: num(cd.duration ?? cd.call_duration ?? cd.duration_seconds),
    phoneSystemUserId: str(body.user?.id) ?? str(body.user_id) ?? null,
    // The contact's details only ever serve as known values to mask: never stored apart from the raw call.
    caller: { name: str(body.full_name) ?? str(body.contact?.name), firstName: str(body.first_name), lastName: str(body.last_name), phone: str(body.phone), email: str(body.email) },
    language: "en",
    turns: [{ speaker: "unknown", text: transcript }],
  });
}

export function makeIntake(getDeps: () => IntakeDeps) {
  return async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
      const route = `${event.httpMethod} ${event.resource}`;
      const d = getDeps();
      if (route === "POST /v1/calls") return await callsApi(d, event);
      if (route === "POST /hooks/{source}/{customerId}") {
        const { source, customerId } = event.pathParameters ?? {};
        if (source === "ghl" && customerId) return await ghlHook(d, customerId, event);
        if (source === "callrail") return notBuilt("CallRail");
        return json(404, { error: "Unknown source" });
      }
      if (route === "POST /v1/uploads") return await uploads(d, event);
      return json(404, { error: "Not found" });
    } catch (e) {
      log("error", "intake failed", { error: errorName(e) });
      return json(500, { error: "Something went wrong; try again" });
    }
  };
}

export const handler = makeIntake(() => awsDeps());
