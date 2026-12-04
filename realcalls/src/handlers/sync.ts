// SetMo → box, signed with HMAC over "<timestamp>.<METHOD>.<path>.<body>" (the
// timestamp within five minutes). No patient data travels this way.
//   PUT    /v1/sync/customers/{customerId}           settings + credential hashes
//   PUT    /v1/sync/customers/{customerId}/roster    staff
//   PUT    /v1/sync/customers/{customerId}/callrail  connect CallRail: the key is checked
//          against CallRail first (it must see the account, on a Healthcare plan),
//          then sealed here. SetMo never keeps it. Answers with the account's companies.
//   GET    /v1/sync/customers/{customerId}/callrail  connection status (never the key) + companies
//   DELETE /v1/sync/customers/{customerId}/callrail  disconnect
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { z } from "zod";
import { SERVICE_KEYS } from "../grade/rubrics";
import type { CustomerSettings, StaffMember } from "../pipeline/types";
import { awsDeps } from "../aws/deps";
import { secretValue } from "../aws/config";
import { CallRailError, makeCallRailClient, type CallRailClient } from "../sources/callrail";
import type { SourceStatus } from "../aws/store";
import { errorName, json, log, verifySignature } from "./shared";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const SettingsBody = z.object({
  baaSignedAt: z.string().max(40).nullable(),
  enabled: z.boolean(),
  services: z.array(z.enum(SERVICE_KEYS)),
  keepDays: z.number().int().min(7).max(60),
  namesOnScreen: z.boolean(),
  monthlyCap: z.number().int().min(0).nullable(),
  filters: z.object({ lines: z.array(z.string().max(40)), newCallersOnly: z.boolean(), minSeconds: z.number().int().min(0).max(3600) }),
  offices: z.array(
    z.object({
      id: z.string().min(1).max(100),
      name: z.string().max(200),
      offerFraming: z.string().max(2000).nullable().optional(),
      lines: z.array(z.string().max(40)).optional(),
      ghlLocationId: z.string().max(100).nullable().optional(),
      callrailCompanyId: z.string().max(100).nullable().optional(),
    }),
  ),
  practiceNames: z.array(z.string().max(200)),
  doctorNames: z.array(z.string().max(200)),
  // Credentials arrive as SHA-256 hashes only; the box never sees the keys themselves.
  apiKeyHashes: z.array(hash),
  hookSecretHashes: z.object({ ghl: hash.optional(), callrail: hash.optional() }),
});
const RosterBody = z.object({
  staff: z.array(
    z.object({
      userId: z.string().min(1).max(100),
      officeId: z.string().min(1).max(100),
      firstName: z.string().max(100),
      lastName: z.string().max(100),
      phoneSystemIds: z.array(z.string().max(200)),
      lines: z.array(z.string().max(40)),
    }),
  ),
});

const CallRailBody = z.object({
  accountId: z.string().regex(/^(\d{6,12}|ACC[A-Za-z0-9]{6,64})$/),
  apiKey: z.string().min(16).max(200).regex(/^[A-Za-z0-9_-]+$/),
});

export type SyncDeps = {
  store: {
    putSettings(settings: CustomerSettings, credentials: { apiKeyHashes: string[]; hookSecretHashes: Record<string, string> }): Promise<void>;
    replaceRoster(customerId: string, staff: StaffMember[]): Promise<void>;
    putSourceCredential(customerId: string, source: string, cred: { accountId: string; apiKey: string }): Promise<void>;
    getSourceCredential(customerId: string, source: string): Promise<{ accountId: string; apiKey: string } | null>;
    sourceStatus(customerId: string, source: string): Promise<SourceStatus | null>;
    deleteSourceCredential(customerId: string, source: string): Promise<void>;
  };
  secret: () => Promise<string>;
  callrail: (apiKey: string) => CallRailClient;
  now?: () => number;
};

/** CallRail's answer, as SetMo's setup screen should say it. */
function callRailProblem(e: unknown) {
  if (e instanceof CallRailError && (e.status === 401 || e.status === 403)) return json(422, { error: "key_refused", message: "CallRail didn't accept that API key." });
  if (e instanceof CallRailError && e.status === 429) return json(503, { error: "rate_limited", message: "CallRail is limiting requests right now. Try again in a few minutes." });
  if (e instanceof CallRailError) return json(502, { error: "callrail_error", message: `CallRail answered ${e.status}. Try again.` });
  throw e;
}

async function callRailRoute(d: SyncDeps, customerId: string, method: string, body: string) {
  if (method === "DELETE") {
    await d.store.deleteSourceCredential(customerId, "callrail");
    log("info", "callrail disconnected", { customerId });
    return json(200, { ok: true });
  }
  if (method === "GET") {
    const status = await d.store.sourceStatus(customerId, "callrail");
    if (!status) return json(200, { connected: false });
    let companies: { id: string; name: string }[] | null = null;
    try {
      const cred = await d.store.getSourceCredential(customerId, "callrail");
      if (cred) companies = await d.callrail(cred.apiKey).companies(cred.accountId);
    } catch (e) {
      log("warn", "callrail companies unavailable", { customerId, error: errorName(e) });
    }
    return json(200, { connected: true, ...status, companies });
  }
  if (method !== "PUT") return json(404, { error: "Not found" });
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return json(400, { error: "Invalid JSON" });
  }
  const b = CallRailBody.safeParse(parsed);
  if (!b.success) return json(422, { error: "check_fields", message: "Check the CallRail account number and API key." });
  try {
    const cr = d.callrail(b.data.apiKey);
    const account = await cr.findAccount(b.data.accountId);
    if (!account) return json(422, { error: "account_not_found", message: "That API key can't see a CallRail account with that number." });
    if (!account.hipaa) {
      return json(422, { error: "not_hipaa", message: "This CallRail account isn't on a Healthcare plan. CallRail's terms don't allow patient calls without one (and its BAA)." });
    }
    const companies = await cr.companies(account.pathId);
    await d.store.putSourceCredential(customerId, "callrail", { accountId: account.pathId, apiKey: b.data.apiKey });
    log("info", "callrail connected", { customerId, companies: companies.length });
    return json(200, { ok: true, account: { id: account.pathId, name: account.name }, companies });
  } catch (e) {
    return callRailProblem(e);
  }
}

export function makeSync(getDeps: () => SyncDeps) {
  return async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
      const d = getDeps();
      const body = event.body ?? "";
      if (!verifySignature(await d.secret(), event.headers ?? {}, event.httpMethod, event.path, body, d.now?.())) return json(401, { error: "Bad or expired signature" });
      const customerId = event.pathParameters?.customerId;
      if (!customerId) return json(404, { error: "Not found" });
      if (event.resource === "/v1/sync/customers/{customerId}/callrail") return await callRailRoute(d, customerId, event.httpMethod, body);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return json(400, { error: "Invalid JSON" });
      }
      if (event.resource === "/v1/sync/customers/{customerId}") {
        const s = SettingsBody.safeParse(parsed);
        if (!s.success) return json(422, { error: "Check the fields", issues: s.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })) });
        const { apiKeyHashes, hookSecretHashes, ...settings } = s.data;
        await d.store.putSettings({ ...settings, customerId }, { apiKeyHashes, hookSecretHashes: Object.fromEntries(Object.entries(hookSecretHashes).filter(([, v]) => v)) as Record<string, string> });
        log("info", "settings synced", { customerId, offices: settings.offices.length, enabled: settings.enabled });
        return json(200, { ok: true });
      }
      if (event.resource === "/v1/sync/customers/{customerId}/roster") {
        const r = RosterBody.safeParse(parsed);
        if (!r.success) return json(422, { error: "Check the fields", issues: r.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })) });
        await d.store.replaceRoster(customerId, r.data.staff);
        log("info", "roster synced", { customerId, staff: r.data.staff.length });
        return json(200, { ok: true });
      }
      return json(404, { error: "Not found" });
    } catch (e) {
      log("error", "sync failed", { error: errorName(e) });
      return json(500, { error: "Something went wrong; try again" });
    }
  };
}

export const handler = makeSync(() => {
  const a = awsDeps();
  return { store: a.store, secret: () => secretValue(a.secrets, a.env.syncSecretArn), callrail: (apiKey: string) => makeCallRailClient(apiKey) };
});
