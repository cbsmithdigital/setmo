// SetMo → box: PUT /v1/sync/customers/{customerId} (settings + credential hashes)
// and PUT /v1/sync/customers/{customerId}/roster (staff). Signed with HMAC over
// "<timestamp>.<METHOD>.<path>.<body>"; the timestamp must be within five
// minutes. No patient data travels this way.
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { z } from "zod";
import { SERVICE_KEYS } from "../grade/rubrics";
import type { CustomerSettings, StaffMember } from "../pipeline/types";
import { awsDeps } from "../aws/deps";
import { secretValue } from "../aws/config";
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

export type SyncDeps = {
  store: {
    putSettings(settings: CustomerSettings, credentials: { apiKeyHashes: string[]; hookSecretHashes: Record<string, string> }): Promise<void>;
    replaceRoster(customerId: string, staff: StaffMember[]): Promise<void>;
  };
  secret: () => Promise<string>;
  now?: () => number;
};

export function makeSync(getDeps: () => SyncDeps) {
  return async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
      const d = getDeps();
      const body = event.body ?? "";
      if (!verifySignature(await d.secret(), event.headers ?? {}, event.httpMethod, event.path, body, d.now?.())) return json(401, { error: "Bad or expired signature" });
      const customerId = event.pathParameters?.customerId;
      if (!customerId) return json(404, { error: "Not found" });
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
  return { store: a.store, secret: () => secretValue(a.secrets, a.env.syncSecretArn) };
});
