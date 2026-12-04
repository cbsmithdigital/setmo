// Real-call grading runs in the box (realcalls/ in this repo), never here. SetMo:
//  - keeps each account's settings and BAA record (RealCallAccount),
//  - sends them, with the roster, to the box (signed; credential hashes only),
//  - issues viewer passes so a signed-in manager's or staff member's browser can
//    load real calls straight from the box (two-step sign-in required),
//  - receives staff-level numbers from the box (no call words, outcomes, call
//    types or times).
// Patient data never passes through SetMo's servers.
import { z } from "zod";
import { prisma } from "@/lib/db";
import { createClient } from "@/lib/supabase/server";
import { getActiveRole, type SessionUser } from "@/lib/auth";
import { mpaOfficeIds } from "@/lib/group";
import { newApiKey, newSecret, signedHeaders, signViewerPass, verifySigned } from "@/lib/realcalls-crypto";
import type { ServiceKey } from "@/generated/prisma/client";

export const ALL_SERVICES: ServiceKey[] = ["IMPLANT", "DENTURE", "COSMETIC", "ORTHO", "WISDOM", "GENERAL"];

export function realCallsConfig() {
  return {
    apiUrl: process.env.REALCALLS_API_URL?.replace(/\/+$/, "") || null,
    syncSecret: process.env.REALCALLS_SYNC_SECRET || null,
    numbersSecret: process.env.REALCALLS_NUMBERS_SECRET || null,
    // PEM in one env line, with \n for line breaks
    passKey: process.env.REALCALLS_PASS_PRIVATE_KEY?.replace(/\\n/g, "\n") || null,
  };
}
export const isRealCallsConnected = () => {
  const c = realCallsConfig();
  return Boolean(c.apiUrl && c.syncSecret && c.passKey);
};

/** The account's practices: an organization's (not prospects), or the single practice itself. */
export async function accountOffices(accountId: string) {
  const org = await prisma.organization.findUnique({ where: { id: accountId }, select: { id: true, name: true } });
  const offices = await prisma.office.findMany({
    where: org ? { organizationId: org.id, isProspect: false } : { id: accountId, isProspect: false },
    select: { id: true, name: true, offerFraming: true },
    orderBy: { name: "asc" },
  });
  return { name: org?.name ?? offices[0]?.name ?? "Account", kind: org ? ("org" as const) : ("office" as const), offices };
}

/** What the box gets for an account: settings plus credential HASHES (never keys or secrets). */
export async function boxSettings(accountId: string) {
  const acc = await prisma.realCallAccount.findUnique({ where: { accountId }, include: { apiKeys: { where: { revokedAt: null }, select: { hash: true } } } });
  if (!acc) return null;
  const scope = await accountOffices(accountId);
  const ghl = await prisma.ghlIntegration.findMany({ where: { officeId: { in: scope.offices.map((o) => o.id) } }, select: { officeId: true, ghlLocationId: true } });
  const ghlByOffice = new Map(ghl.map((g) => [g.officeId, g.ghlLocationId]));
  return {
    baaSignedAt: acc.baaSignedAt?.toISOString() ?? null,
    enabled: acc.enabled,
    services: acc.services.length ? acc.services : ALL_SERVICES,
    keepDays: acc.keepDays,
    namesOnScreen: acc.namesOnScreen,
    monthlyCap: acc.monthlyCap,
    filters: { lines: acc.lines, newCallersOnly: acc.newCallersOnly, minSeconds: acc.minSeconds },
    offices: scope.offices.map((o) => ({ id: o.id, name: o.name, offerFraming: o.offerFraming ?? null, ghlLocationId: ghlByOffice.get(o.id) ?? null })),
    practiceNames: [...new Set([scope.name, ...scope.offices.map((o) => o.name)])],
    doctorNames: acc.doctorNames,
    apiKeyHashes: acc.apiKeys.map((k) => k.hash),
    hookSecretHashes: acc.ghlSecretHash ? { ghl: acc.ghlSecretHash } : {},
  };
}

/** The people the box matches calls to: the account's practice staff (workforce, not patient data). */
export async function boxRoster(accountId: string) {
  const scope = await accountOffices(accountId);
  const users = await prisma.user.findMany({
    where: { officeId: { in: scope.offices.map((o) => o.id) }, status: { not: "DISABLED" } },
    select: { id: true, officeId: true, firstName: true, lastName: true, ghlUserMaps: { select: { ghlUserId: true } } },
  });
  return {
    staff: users.map((u) => ({ userId: u.id, officeId: u.officeId!, firstName: u.firstName ?? "", lastName: u.lastName ?? "", phoneSystemIds: u.ghlUserMaps.map((m) => m.ghlUserId), lines: [] as string[] })),
  };
}

/** A signed PUT to the box. The signature covers the path from /v1 on (no stage prefix). */
async function putToBox(path: string, body: unknown) {
  const c = realCallsConfig();
  if (!c.apiUrl || !c.syncSecret) throw new Error("Real calls aren't connected yet");
  const json = JSON.stringify(body);
  const res = await fetch(`${c.apiUrl}${path}`, { method: "PUT", headers: signedHeaders(c.syncSecret, "PUT", path, json), body: json, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`The real-call service answered ${res.status}`);
}

/** Sends an account's settings and roster to the box; records when, or why it didn't. */
export async function syncRealCallAccount(accountId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const settings = await boxSettings(accountId);
    if (!settings) return { ok: false, error: "Real calls aren't set up for this account" };
    await putToBox(`/v1/sync/customers/${accountId}`, settings);
    await putToBox(`/v1/sync/customers/${accountId}/roster`, await boxRoster(accountId));
    await prisma.realCallAccount.update({ where: { accountId }, data: { lastSyncedAt: new Date(), lastSyncError: null } });
    return { ok: true };
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 200) : "Sync failed";
    await prisma.realCallAccount.update({ where: { accountId }, data: { lastSyncError: error } }).catch(() => undefined);
    return { ok: false, error };
  }
}

export const SettingsInput = z.object({
  baaSignedAt: z.string().nullable(), // YYYY-MM-DD from the form, or null
  baaSignerName: z.string().max(120).nullable(),
  baaSignerTitle: z.string().max(120).nullable(),
  baaVersion: z.string().max(60).nullable(),
  enabled: z.boolean(),
  services: z.array(z.enum(["IMPLANT", "DENTURE", "COSMETIC", "ORTHO", "WISDOM", "GENERAL"])),
  keepDays: z.number().int().min(7).max(60),
  namesOnScreen: z.boolean(),
  monthlyCap: z.number().int().min(0).max(100_000).nullable(),
  minSeconds: z.number().int().min(0).max(3600),
  newCallersOnly: z.boolean(),
  lines: z.array(z.string().max(40)).max(50),
  doctorNames: z.array(z.string().max(120)).max(50),
});

export async function saveRealCallSettings(accountId: string, input: z.infer<typeof SettingsInput>) {
  if (input.enabled && !input.baaSignedAt) throw new Error("Record the signed BAA before turning real calls on");
  const data = { ...input, baaSignedAt: input.baaSignedAt ? new Date(`${input.baaSignedAt}T12:00:00Z`) : null };
  await prisma.realCallAccount.upsert({ where: { accountId }, update: data, create: { accountId, ...data } });
}

/** A new Calls API key: returned ONCE, stored only as a hash. */
export async function createRealCallKey(accountId: string, label: string) {
  const acc = await prisma.realCallAccount.findUnique({ where: { accountId }, select: { id: true } });
  if (!acc) throw new Error("Set up real calls for this account first");
  const k = newApiKey();
  await prisma.realCallApiKey.create({ data: { accountId: acc.id, label: label.trim() || "Calls API", hash: k.hash, lastFour: k.lastFour } });
  return k.key;
}

export async function revokeRealCallKey(accountId: string, keyId: string) {
  const acc = await prisma.realCallAccount.findUnique({ where: { accountId }, select: { id: true } });
  if (!acc) return;
  await prisma.realCallApiKey.updateMany({ where: { id: keyId, accountId: acc.id, revokedAt: null }, data: { revokedAt: new Date() } });
}

/** A new GHL webhook link (replacing any old one): returned ONCE, the secret stored only as a hash. */
export async function newGhlWebhook(accountId: string): Promise<string> {
  const c = realCallsConfig();
  if (!c.apiUrl) throw new Error("Real calls aren't connected yet");
  const s = newSecret();
  await prisma.realCallAccount.update({ where: { accountId }, data: { ghlSecretHash: s.hash } });
  return `${c.apiUrl}/hooks/ghl/${accountId}?key=${s.secret}`;
}

/** Whether this person's practice has real calls turned on (for the menu). Never while viewing as someone. */
export async function hasRealCalls(user: NonNullable<SessionUser>): Promise<boolean> {
  if (user.impersonatedBy || user.callCenterPodId) return false;
  if (!["SETTER", "OFFICE_ADMIN", "GROUP_ADMIN", "MULTI_PRACTICE_ADMIN"].includes(getActiveRole(user))) return false;
  const ids = [user.organizationId, user.officeId].filter((x): x is string => Boolean(x));
  if (!ids.length) return false;
  return Boolean(await prisma.realCallAccount.findFirst({ where: { accountId: { in: ids }, enabled: true, baaSignedAt: { not: null } }, select: { id: true } }));
}

type PassResult =
  | { ok: true; pass: string; apiUrl: string; expiresIn: number; role: "manager" | "staff"; offices: { id: string; name: string }[]; staff: { id: string; name: string; officeId: string }[] }
  | { ok: false; status: number; error: string; needsMfa?: boolean };

/** A viewer pass for the box: managers get their offices, staff their own calls. */
export async function issueViewerPass(user: NonNullable<SessionUser>): Promise<PassResult> {
  const c = realCallsConfig();
  if (!c.apiUrl || !c.passKey) return { ok: false, status: 503, error: "Real calls aren't connected yet" };
  // Viewing as someone never opens their real calls (patient data).
  if (user.impersonatedBy) return { ok: false, status: 403, error: "View as can't open real calls" };
  const candidates = [user.organizationId, user.officeId].filter((x): x is string => Boolean(x));
  const acc = (await prisma.realCallAccount.findMany({ where: { accountId: { in: candidates } } })).sort((a, b) => candidates.indexOf(a.accountId) - candidates.indexOf(b.accountId))[0];
  if (!acc?.enabled || !acc.baaSignedAt) return { ok: false, status: 404, error: "Real calls aren't turned on for your practice" };

  const supabase = await createClient();
  const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (data?.currentLevel !== "aal2") return { ok: false, status: 403, error: "Real calls need two-step sign-in", needsMfa: true };

  const role = getActiveRole(user);
  let passRole: "manager" | "staff";
  let offices: string[];
  if (role === "SETTER") {
    passRole = "staff";
    offices = [];
  } else if (role === "OFFICE_ADMIN") {
    passRole = "manager";
    offices = user.officeId ? [user.officeId] : [];
  } else if (role === "GROUP_ADMIN") {
    passRole = "manager";
    offices = (await accountOffices(acc.accountId)).offices.map((o) => o.id);
  } else if (role === "MULTI_PRACTICE_ADMIN") {
    passRole = "manager";
    offices = await mpaOfficeIds(user.id, user.organizationId);
  } else {
    return { ok: false, status: 403, error: "Real calls are for practice managers and their staff" };
  }
  // Names for the screens (SetMo's own data, not patient data; not in the pass).
  const officeRows = offices.length ? await prisma.office.findMany({ where: { id: { in: offices } }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : [];
  const staffRows =
    passRole === "manager" && offices.length
      ? await prisma.user.findMany({ where: { officeId: { in: offices }, status: { not: "DISABLED" } }, select: { id: true, firstName: true, lastName: true, email: true, officeId: true }, orderBy: { firstName: "asc" } })
      : [];
  return {
    ok: true,
    pass: signViewerPass({ sub: user.id, cust: acc.accountId, role: passRole, offices, mfa: true }, c.passKey),
    apiUrl: c.apiUrl,
    expiresIn: 600,
    role: passRole,
    offices: officeRows,
    staff: staffRows.map((u) => ({ id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email, officeId: u.officeId! })),
  };
}

const NumbersBody = z.object({
  customerId: z.string().min(1),
  staff: z.array(z.object({ officeId: z.string().nullable(), staffUserId: z.string().nullable(), graded: z.number().int().min(1), overall: z.number(), skills: z.record(z.string(), z.number()) })).max(5000),
});

/** The box's hourly staff-level numbers. Only offices and people in that account are kept. */
export async function recordNumbers(req: Request): Promise<{ status: number; body: Record<string, unknown> }> {
  const c = realCallsConfig();
  if (!c.numbersSecret) return { status: 503, body: { error: "Not connected" } };
  const raw = await req.text();
  if (!verifySigned(c.numbersSecret, req.headers.get("x-setmo-timestamp"), req.headers.get("x-setmo-signature"), "POST", new URL(req.url).pathname, raw)) {
    return { status: 401, body: { error: "Bad or expired signature" } };
  }
  let parsed;
  try {
    parsed = NumbersBody.safeParse(JSON.parse(raw));
  } catch {
    return { status: 400, body: { error: "Invalid JSON" } };
  }
  if (!parsed.success) return { status: 422, body: { error: "Check the fields" } };
  const scope = await accountOffices(parsed.data.customerId);
  const officeIds = new Set(scope.offices.map((o) => o.id));
  const people = new Set((await prisma.user.findMany({ where: { officeId: { in: [...officeIds] } }, select: { id: true } })).map((u) => u.id));
  const rows = parsed.data.staff
    .filter((s) => (s.officeId == null || officeIds.has(s.officeId)) && (s.staffUserId == null || people.has(s.staffUserId)))
    .map((s) => ({ accountId: parsed.data.customerId, officeId: s.officeId, staffUserId: s.staffUserId, graded: s.graded, overall: Math.max(1, Math.min(5, s.overall)), skills: s.skills }));
  if (rows.length) await prisma.realCallStaffStat.createMany({ data: rows });
  return { status: 200, body: { ok: true, kept: rows.length } };
}

/** Everything the platform's Real calls card shows for an account. */
export async function getRealCallAdmin(accountId: string) {
  const acc = await prisma.realCallAccount.findUnique({ where: { accountId }, include: { apiKeys: { orderBy: { createdAt: "desc" } } } });
  const scope = await accountOffices(accountId);
  const ghlOffices = await prisma.ghlIntegration.count({ where: { officeId: { in: scope.offices.map((o) => o.id) } } });
  return {
    connected: isRealCallsConnected(),
    offices: scope.offices.length,
    ghlOffices,
    settings: acc
      ? {
          baaSignedAt: acc.baaSignedAt ? acc.baaSignedAt.toISOString().slice(0, 10) : null,
          baaSignerName: acc.baaSignerName,
          baaSignerTitle: acc.baaSignerTitle,
          baaVersion: acc.baaVersion,
          enabled: acc.enabled,
          services: acc.services,
          keepDays: acc.keepDays,
          namesOnScreen: acc.namesOnScreen,
          monthlyCap: acc.monthlyCap,
          minSeconds: acc.minSeconds,
          newCallersOnly: acc.newCallersOnly,
          lines: acc.lines,
          doctorNames: acc.doctorNames,
        }
      : null,
    keys: (acc?.apiKeys ?? []).map((k) => ({ id: k.id, label: k.label, lastFour: k.lastFour, createdAt: k.createdAt.toISOString(), revokedAt: k.revokedAt ? k.revokedAt.toISOString() : null })),
    ghlLinkSet: Boolean(acc?.ghlSecretHash),
    lastSyncedAt: acc?.lastSyncedAt ? acc.lastSyncedAt.toISOString() : null,
    lastSyncError: acc?.lastSyncError ?? null,
  };
}
export type RealCallAdmin = Awaited<ReturnType<typeof getRealCallAdmin>>;
