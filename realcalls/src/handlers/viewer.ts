// The viewer API, called straight from a signed-in SetMo user's browser:
//   GET  /v1/calls?officeId=&limit=&cursor=   a manager's office list, or a staff member's own calls
//   GET  /v1/calls/{id}                       one call: grade, notes, transcript
//   POST /v1/calls/{id}/assign                a manager says who took the call
//
// Auth: SetMo's pass, an ES256 JWT (iss "setmo", aud "realcalls", at most 10
// minutes old, mfa true). Managers see their offices' calls; staff only their
// own. Every view and assignment goes to the audit table. Within the keep window,
// where the customer allows names on screen, real values are filled back in
// here and sent no-store; nothing unmasked is ever written anywhere.
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { importSPKI, jwtVerify } from "jose";
import { z } from "zod";
import type { MaskKey, Turn } from "../mask/types";
import { anonymizeText, unmaskText, unmaskTurns } from "../mask/unmask";
import type { CallRecord, CustomerSettings, StaffMatch, StaffMember } from "../pipeline/types";
import type { CallGrade } from "../grade/grader";
import type { AuditEntry } from "../aws/store";
import { awsDeps } from "../aws/deps";
import { parameterValue } from "../aws/config";
import { bearer, errorName, header, json, log, withCors } from "./shared";

const Pass = z.object({
  sub: z.string().min(1),
  cust: z.string().min(1),
  role: z.enum(["manager", "staff"]),
  offices: z.array(z.string()),
  mfa: z.literal(true),
});
type Pass = z.infer<typeof Pass>;

export type ViewerDeps = {
  store: {
    getRecord(callId: string): Promise<CallRecord | null>;
    getTranscript(callId: string, now?: Date): Promise<Turn[] | null>;
    getKey(callId: string, now?: Date): Promise<MaskKey | null>;
    getSettings(customerId: string): Promise<CustomerSettings | null>;
    getRoster(customerId: string): Promise<StaffMember[]>;
    list(index: "byOffice" | "byStaff", id: string, opts?: { limit?: number; cursor?: string }): Promise<{ items: CallRecord[]; cursor: string | null }>;
    assignStaff(record: CallRecord, staff: StaffMatch): Promise<CallRecord>;
    audit(entry: AuditEntry): Promise<void>;
  };
  /** SetMo's ES256 public key (PEM). */
  passKey: () => Promise<string>;
  now?: () => Date;
};

async function verifyPass(d: ViewerDeps, token: string | null): Promise<Pass | null> {
  if (!token) return null;
  try {
    const key = await importSPKI(await d.passKey(), "ES256");
    const { payload } = await jwtVerify(token, key, { issuer: "setmo", audience: "realcalls", algorithms: ["ES256"], maxTokenAge: "10m", requiredClaims: ["exp", "iat", "sub"], currentDate: d.now?.() });
    const p = Pass.safeParse(payload);
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}

const canSee = (p: Pass, r: CallRecord) => r.customerId === p.cust && (p.role === "manager" ? Boolean(r.officeId && p.offices.includes(r.officeId)) : r.staff.userId === p.sub);

/** Every free-text field of a grade, run through `f`. */
function mapGrade(g: CallGrade, f: (t: string) => string): CallGrade {
  const n = (t: string | null) => (t ? f(t) : t);
  return {
    ...g,
    skills: g.skills.map((s) => ({ ...s, reasoning: f(s.reasoning) })),
    wins: g.wins.map(f),
    misses: g.misses.map(f),
    phrases: g.phrases.map((p) => ({ from: f(p.from), to: f(p.to) })),
    coaching: n(g.coaching),
    nextScenario: n(g.nextScenario),
    narrative: n(g.narrative),
    outcome: {
      ...g.outcome,
      leadStates: g.outcome.leadStates.map((l) => ({ ...l, evidence: f(l.evidence) })),
      bookedQuality: g.outcome.bookedQuality ? { ...g.outcome.bookedQuality, riskFlags: g.outcome.bookedQuality.riskFlags.map(f) } : null,
      nextAction: n(g.outcome.nextAction),
    },
  };
}

/** A list row: no transcript, notes read as plain words. */
function summary(r: CallRecord) {
  return {
    callId: r.callId,
    officeId: r.officeId,
    receivedAt: r.receivedAt,
    startedAt: r.startedAt,
    durationSeconds: r.durationSeconds,
    direction: r.direction,
    status: r.status,
    staff: r.staff,
    callType: r.triage?.callType ?? null,
    overall: r.grade?.overall ?? null,
    booked: r.grade?.booked ?? null,
    disposition: r.grade?.outcome.disposition ?? null,
    narrative: r.grade?.narrative ? anonymizeText(r.grade.narrative) : null,
  };
}

export function makeViewer(getDeps: () => ViewerDeps) {
  const route = makeRoutes(getDeps);
  return async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => withCors(await route(event), header(event.headers, "origin"));
}

function makeRoutes(getDeps: () => ViewerDeps) {
  return async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
      const d = getDeps();
      const pass = await verifyPass(d, bearer(event.headers));
      if (!pass) return json(401, { error: "Sign in again" });
      const now = d.now?.() ?? new Date();
      const route = `${event.httpMethod} ${event.resource}`;

      if (route === "GET /v1/calls") {
        const q = event.queryStringParameters ?? {};
        const limit = Math.max(1, Math.min(100, Number(q.limit) || 50));
        let page;
        if (pass.role === "manager") {
          if (!q.officeId || !pass.offices.includes(q.officeId)) return json(403, { error: "Not one of your offices" });
          page = await d.store.list("byOffice", q.officeId, { limit, cursor: q.cursor });
        } else {
          page = await d.store.list("byStaff", pass.sub, { limit, cursor: q.cursor });
        }
        const items = page.items.filter((r) => canSee(pass, r)).map(summary);
        return json(200, { items, cursor: page.cursor });
      }

      const callId = event.pathParameters?.id;
      if (!callId) return json(404, { error: "Not found" });
      const record = await d.store.getRecord(callId);
      if (!record || !canSee(pass, record)) return json(404, { error: "Not found" });

      if (route === "GET /v1/calls/{id}") {
        const [settings, transcript] = await Promise.all([d.store.getSettings(record.customerId), d.store.getTranscript(callId, now)]);
        const key = transcript && settings?.namesOnScreen ? await d.store.getKey(callId, now) : null;
        await d.store.audit({ callId, customerId: record.customerId, userId: pass.sub, role: pass.role, action: "view", at: now, detail: { namesShown: Boolean(key) } });
        // Names on screen within the window; labels within the window when names
        // are off; plain words ("the caller") once the transcript is gone.
        const f = key ? (t: string) => unmaskText(t, key) : transcript ? (t: string) => t : anonymizeText;
        return json(200, {
          call: { ...summary(record), triage: record.triage ?? null, grade: record.grade ? mapGrade(record.grade, f) : null, expiresAt: record.expiresAt ?? null },
          transcript: transcript ? (key ? unmaskTurns(transcript, key) : transcript) : null,
          namesShown: Boolean(key),
        });
      }

      if (route === "POST /v1/calls/{id}/assign") {
        if (pass.role !== "manager") return json(403, { error: "Managers only" });
        const body = z.object({ staffUserId: z.string().min(1).nullable() }).safeParse(JSON.parse(event.body ?? "null"));
        if (!body.success) return json(422, { error: "Say who took the call" });
        let staff: StaffMatch = { userId: null, firstName: null, how: "none" };
        if (body.data.staffUserId) {
          const person = (await d.store.getRoster(record.customerId)).find((s) => s.userId === body.data.staffUserId && s.officeId === record.officeId);
          if (!person) return json(422, { error: "That person isn't on this office's team" });
          staff = { userId: person.userId, firstName: person.firstName, how: "manual" };
        }
        const updated = await d.store.assignStaff(record, staff);
        await d.store.audit({ callId, customerId: record.customerId, userId: pass.sub, role: pass.role, action: "assign", at: now, detail: { staffUserId: staff.userId } });
        return json(200, { call: summary(updated) });
      }
      return json(404, { error: "Not found" });
    } catch (e) {
      log("error", "viewer failed", { error: errorName(e) });
      return json(500, { error: "Something went wrong; try again" });
    }
  };
}

export const handler = makeViewer(() => {
  const a = awsDeps();
  return { store: a.store, passKey: () => parameterValue(a.ssm, a.env.passKeyParam) };
});
