// Real-call grading runs in the box (realcalls/ in this repo), never here. SetMo:
//  - keeps each account's settings and BAA record (RealCallAccount),
//  - sends them, with the roster, to the box (signed; credential hashes only),
//  - issues viewer passes so a signed-in manager's or staff member's browser can
//    load real calls straight from the box (two-step sign-in required),
//  - receives staff-level numbers from the box: per day and staff member, graded
//    calls and score sums for the skills every call type shares (no call words,
//    ids, outcomes, call types or times). See realcalls-numbers.ts.
// Patient data never passes through SetMo's servers.
import { z } from "zod";
import { prisma } from "@/lib/db";
import { createClient } from "@/lib/supabase/server";
import { getActiveRole, type SessionUser } from "@/lib/auth";
import { mpaOfficeIds } from "@/lib/group";
import { newApiKey, newSecret, signedHeaders, signViewerPass, staffEmailId, verifySigned } from "@/lib/realcalls-crypto";
import { planStatChanges, readNumbersMessage, scopeRows } from "@/lib/realcalls-numbers";
import { REAL_SKILLS, refreshRealCallRecommendations } from "@/lib/realcalls-stats";
import { Prisma, type ServiceKey } from "@/generated/prisma/client";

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
  const callrailByOffice = (acc.callrailOffices ?? {}) as Record<string, string>;
  return {
    baaSignedAt: acc.baaSignedAt?.toISOString() ?? null,
    enabled: acc.enabled,
    services: acc.services.length ? acc.services : ALL_SERVICES,
    keepDays: acc.keepDays,
    namesOnScreen: acc.namesOnScreen,
    monthlyCap: acc.monthlyCap,
    filters: { lines: acc.lines, newCallersOnly: acc.newCallersOnly, minSeconds: acc.minSeconds },
    offices: scope.offices.map((o) => ({ id: o.id, name: o.name, offerFraming: o.offerFraming ?? null, ghlLocationId: ghlByOffice.get(o.id) ?? null, callrailCompanyId: callrailByOffice[o.id] ?? null })),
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
    select: { id: true, officeId: true, firstName: true, lastName: true, email: true, ghlUserMaps: { select: { ghlUserId: true } } },
  });
  return {
    // Phone-system ids: GHL user ids, and the email as a hash (CallRail names
    // whoever answered inside CallRail by email).
    staff: users.map((u) => ({ userId: u.id, officeId: u.officeId!, firstName: u.firstName ?? "", lastName: u.lastName ?? "", phoneSystemIds: [...u.ghlUserMaps.map((m) => m.ghlUserId), ...(u.email ? [staffEmailId(u.email)] : [])], lines: [] as string[] })),
  };
}

/** A signed request to the box. The signature covers the path from /v1 on (no stage prefix). */
async function boxRequest(method: "PUT" | "GET" | "DELETE", path: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const c = realCallsConfig();
  if (!c.apiUrl || !c.syncSecret) throw new Error("Real calls aren't connected yet");
  const json = body === undefined ? "" : JSON.stringify(body);
  const res = await fetch(`${c.apiUrl}${path}`, { method, headers: signedHeaders(c.syncSecret, method, path, json), ...(json ? { body: json } : {}), signal: AbortSignal.timeout(20_000) });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

async function putToBox(path: string, body: unknown) {
  const r = await boxRequest("PUT", path, body);
  if (r.status < 200 || r.status >= 300) throw new Error(`The real-call service answered ${r.status}`);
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

const dayDate = (day: string) => new Date(`${day}T00:00:00.000Z`);

/** The box's staff numbers (hourly; each message replaces its days). Only the
 *  account's offices and people are kept. Training recommendations are refreshed
 *  for the people whose numbers changed. */
export async function recordNumbers(req: Request): Promise<{ status: number; body: Record<string, unknown> }> {
  const c = realCallsConfig();
  if (!c.numbersSecret) return { status: 503, body: { error: "Not connected" } };
  const raw = await req.text();
  if (!verifySigned(c.numbersSecret, req.headers.get("x-setmo-timestamp"), req.headers.get("x-setmo-signature"), "POST", new URL(req.url).pathname, raw)) {
    return { status: 401, body: { error: "Bad or expired signature" } };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { status: 400, body: { error: "Invalid JSON" } };
  }
  const msg = readNumbersMessage(json);
  if (!msg) return { status: 422, body: { error: "Check the fields" } };

  const scope = await accountOffices(msg.customerId);
  const officeIds = new Set(scope.offices.map((o) => o.id));
  const people = new Set((await prisma.user.findMany({ where: { officeId: { in: [...officeIds] } }, select: { id: true } })).map((u) => u.id));
  const rows = scopeRows(msg.rows, { officeIds, people, skills: REAL_SKILLS });
  const stored = await prisma.realCallStaffStat.findMany({ where: { accountId: msg.customerId, day: { gte: dayDate(msg.from), lte: dayDate(msg.to) } } });
  const plan = planStatChanges(
    stored.map((r) => ({ id: r.id, day: r.day.toISOString().slice(0, 10), officeId: r.officeId, staffUserId: r.staffUserId, graded: r.graded, overallSum: r.overallSum, skillSums: (r.skillSums ?? {}) as Record<string, number> })),
    rows,
  );
  const changes = plan.create.length + plan.update.length + plan.remove.length;
  if (changes) {
    await prisma.$transaction([
      prisma.realCallStaffStat.deleteMany({ where: { id: { in: plan.remove } } }),
      ...plan.update.map((u) => prisma.realCallStaffStat.update({ where: { id: u.id }, data: { graded: u.row.graded, overallSum: u.row.overallSum, skillSums: u.row.skillSums } })),
      prisma.realCallStaffStat.createMany({
        data: plan.create.map((r) => ({ accountId: msg.customerId, day: dayDate(r.day), officeId: r.officeId, staffUserId: r.staffUserId, graded: r.graded, overallSum: r.overallSum, skillSums: r.skillSums })),
      }),
    ]);
    const removed = new Set(plan.remove);
    const touched = new Set<string>();
    for (const r of [...plan.create, ...plan.update.map((u) => u.row)]) if (r.staffUserId) touched.add(r.staffUserId);
    for (const r of stored) if (removed.has(r.id) && r.staffUserId) touched.add(r.staffUserId);
    // The numbers are stored either way; these run again with the next change.
    await refreshRealCallRecommendations([...touched]).catch((e) => console.error("[realcalls] recommendations failed:", (e as { name?: string })?.name ?? "Error"));
    await checkRealCallCap(msg.customerId).catch((e) => console.error("[realcalls] cap check failed:", (e as { name?: string })?.name ?? "Error"));
  }
  return { status: 200, body: { ok: true, rows: rows.length, created: plan.create.length, updated: plan.update.length, removed: plan.remove.length } };
}

const CAP_WARN = 0.8;

/** The monthly limit's emails: at 80% of it and when it's reached, once each a
 *  month (claimed in one conditional update, so two messages arriving together
 *  send one email). Counted from the box's numbers: graded calls on days this
 *  month (UTC), as the box counts its cap. */
export async function checkRealCallCap(accountId: string, now = new Date()): Promise<void> {
  const acc = await prisma.realCallAccount.findUnique({ where: { accountId }, select: { enabled: true, monthlyCap: true, capAlertMonth: true, capAlertStage: true } });
  if (!acc?.enabled || !acc.monthlyCap) return;
  const month = now.toISOString().slice(0, 7);
  const sum = await prisma.realCallStaffStat.aggregate({ where: { accountId, day: { gte: new Date(`${month}-01T00:00:00.000Z`) } }, _sum: { graded: true } });
  const graded = sum._sum.graded ?? 0;
  const level = graded >= acc.monthlyCap ? 100 : graded >= acc.monthlyCap * CAP_WARN ? 80 : 0;
  if (!level || (acc.capAlertMonth === month && acc.capAlertStage >= level)) return;
  const claim = await prisma.realCallAccount.updateMany({
    where: { accountId, OR: [{ capAlertMonth: null }, { capAlertMonth: { not: month } }, { capAlertStage: { lt: level } }] },
    data: { capAlertMonth: month, capAlertStage: level },
  });
  if (claim.count !== 1) return;

  const [{ sendBillingAlert, sendRealCallCapEmail }, { officeAdmins }] = await Promise.all([import("@/lib/email"), import("@/lib/usage")]);
  const scope = await accountOffices(accountId);
  const admins =
    scope.kind === "org"
      ? await prisma.user.findMany({ where: { status: "ACTIVE", organizationId: accountId, OR: [{ role: "GROUP_ADMIN" }, { memberships: { some: { role: "GROUP_ADMIN", scopeId: accountId } } }] }, select: { email: true } })
      : await officeAdmins(accountId);
  const to = [...new Set(admins.map((a) => a.email).filter(Boolean))];
  const origin = process.env.NEXT_PUBLIC_APP_URL ?? "https://setmo.growdental.ai";
  const reached = level === 100;
  await sendRealCallCapEmail({ to, accountName: scope.name, graded, cap: acc.monthlyCap, reached, link: `${origin}/realcalls` });
  await sendBillingAlert({
    subject: `Real calls: ${scope.name} ${reached ? "reached" : "is at 80% of"} its monthly limit`,
    heading: reached ? "A real-call limit was reached" : "A real-call limit is at 80%",
    lines: [`${scope.name}: ${graded} of ${acc.monthlyCap} graded real calls this month.`, reached ? "New calls aren't graded until the 1st. Raise the limit in Platform, Accounts, Real calls if they want more." : "They've been told. Raise the limit in Platform, Accounts, Real calls if they want more.", `Admins emailed: ${to.length}.`],
  });
}

// ---- CallRail: the box pulls calls with the practice's read-only API key ----
// The key passes through here once, on its way to the box (which checks it with
// CallRail, then seals it). SetMo stores only the account number and the key's
// last four characters, and never logs it.

type CallRailCompany = { id: string; name: string };
const companiesOf = (v: unknown): CallRailCompany[] =>
  Array.isArray(v) ? v.filter((c): c is CallRailCompany => Boolean(c) && typeof c.id === "string" && typeof c.name === "string").map((c) => ({ id: c.id, name: c.name })) : [];

export async function connectCallRail(accountId: string, input: { callrailAccountId: string; apiKey: string }): Promise<{ companies: number }> {
  const acc = await prisma.realCallAccount.findUnique({ where: { accountId }, select: { id: true } });
  if (!acc) throw new Error("Set up real calls for this account first");
  const r = await boxRequest("PUT", `/v1/sync/customers/${accountId}/callrail`, { accountId: input.callrailAccountId.trim(), apiKey: input.apiKey.trim() });
  if (r.status !== 200) throw new Error(typeof r.data.message === "string" ? r.data.message : `The real-call service answered ${r.status}`);
  const companies = companiesOf(r.data.companies);
  const account = r.data.account as { id?: string } | undefined;
  // One company per office is the usual setup: an account with a single office and company is mapped straight away.
  const scope = await accountOffices(accountId);
  const offices = scope.offices.length === 1 && companies.length === 1 ? { [scope.offices[0].id]: companies[0].id } : undefined;
  await prisma.realCallAccount.update({
    where: { accountId },
    data: { callrailAccountId: account?.id ?? input.callrailAccountId.trim(), callrailKeyLast4: input.apiKey.trim().slice(-4), callrailConnectedAt: new Date(), callrailCompanies: companies, ...(offices ? { callrailOffices: offices } : {}) },
  });
  return { companies: companies.length };
}

/** The box's view of the connection (never the key): the last check, and the account's companies now. */
export async function refreshCallRail(accountId: string): Promise<{ connected: boolean; lastRunAt: string | null; lastStatus: string | null; lastCounts: Record<string, number> | null }> {
  const r = await boxRequest("GET", `/v1/sync/customers/${accountId}/callrail`);
  if (r.status !== 200) throw new Error(`The real-call service answered ${r.status}`);
  if (r.data.connected && Array.isArray(r.data.companies)) await prisma.realCallAccount.update({ where: { accountId }, data: { callrailCompanies: companiesOf(r.data.companies) } });
  return {
    connected: Boolean(r.data.connected),
    lastRunAt: (r.data.lastRunAt as string) ?? null,
    lastStatus: (r.data.lastStatus as string) ?? null,
    lastCounts: (r.data.lastCounts as Record<string, number>) ?? null,
  };
}

export async function disconnectCallRail(accountId: string): Promise<void> {
  const r = await boxRequest("DELETE", `/v1/sync/customers/${accountId}/callrail`);
  if (r.status !== 200) throw new Error(`The real-call service answered ${r.status}`);
  await prisma.realCallAccount.update({ where: { accountId }, data: { callrailAccountId: null, callrailKeyLast4: null, callrailConnectedAt: null, callrailCompanies: Prisma.DbNull, callrailOffices: Prisma.DbNull } });
}

/** Which CallRail company is which office. Only the account's offices and its listed companies. */
export async function saveCallRailOffices(accountId: string, map: Record<string, string | null>): Promise<void> {
  const acc = await prisma.realCallAccount.findUnique({ where: { accountId }, select: { callrailCompanies: true } });
  const companyIds = new Set(companiesOf(acc?.callrailCompanies).map((c) => c.id));
  const officeIds = new Set((await accountOffices(accountId)).offices.map((o) => o.id));
  const clean: Record<string, string> = {};
  for (const [officeId, companyId] of Object.entries(map)) {
    if (!companyId) continue;
    if (!officeIds.has(officeId) || !companyIds.has(companyId)) throw new Error("That office or CallRail company isn't on this account");
    clean[officeId] = companyId;
  }
  await prisma.realCallAccount.update({ where: { accountId }, data: { callrailOffices: clean } });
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
    officeList: scope.offices.map((o) => ({ id: o.id, name: o.name })),
    callrail: acc?.callrailConnectedAt
      ? {
          accountId: acc.callrailAccountId,
          last4: acc.callrailKeyLast4,
          connectedAt: acc.callrailConnectedAt.toISOString(),
          companies: companiesOf(acc.callrailCompanies),
          offices: (acc.callrailOffices ?? {}) as Record<string, string>,
        }
      : null,
    lastSyncedAt: acc?.lastSyncedAt ? acc.lastSyncedAt.toISOString() : null,
    lastSyncError: acc?.lastSyncError ?? null,
  };
}
export type RealCallAdmin = Awaited<ReturnType<typeof getRealCallAdmin>>;
