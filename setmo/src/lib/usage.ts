import { prisma } from "@/lib/db";
import { minuteQuote, tokenQuote, minutesToTokens } from "@/lib/pricing";
import { getPricingConfig, getPlatformConfig } from "@/lib/config";

// Minimum remaining time required to start a new (non-assessment) session.
const MIN_START_SECONDS = 60;

// Pay-as-you-go minute balance per location: purchased minutes (roll over, never
// reset) minus minutes consumed by real calls. Assessment (isAudit) calls are
// free — SetMo covers them — so they never count against the balance, and nor
// do calls marked FAILED (never scored, or no transcript came; lib/rescore).
export async function getMinuteBalance(officeId: string): Promise<{ purchasedMin: number; usedMin: number; remainingMin: number; remainingSeconds: number }> {
  const [purchases, used] = await Promise.all([
    prisma.conversationBundle.aggregate({ where: { officeId }, _sum: { minutesPurchased: true } }),
    // Exclude sessions metered against another pool: group/DSO coach (organizationId),
    // call-center agents' practice calls (callCenterOrgId) and calls started through
    // a partner's API (partnerId — the partner's wallet pays) — none draws this
    // office's balance, so a served office is never billed for a call center's agents.
    // kind LIVE excluded: ingested real calls never draw down the practice pool
    prisma.session.aggregate({ where: { officeId, organizationId: null, callCenterOrgId: null, partnerId: null, isAudit: false, kind: { not: "LIVE" }, status: { not: "FAILED" }, durationSeconds: { not: null } }, _sum: { durationSeconds: true } }),
  ]);
  const purchasedMin = purchases._sum.minutesPurchased ?? 0;
  const usedMin = Math.round((used._sum.durationSeconds ?? 0) / 60);
  const remainingMin = purchasedMin - usedMin;
  return { purchasedMin, usedMin, remainingMin, remainingSeconds: Math.max(0, remainingMin * 60) };
}

/** Append purchased minutes to a location's rolling balance (one row per purchase).
 *  Pass `amountCents` to record the actual (post-discount) cash; otherwise the
 *  list price is used. */
export async function addMinutes(officeId: string, minutes: number, stripePaymentIntent?: string | null, amountCents?: number) {
  const cents = amountCents ?? Math.round(minuteQuote(minutes, await getPricingConfig()).total * 100);
  return prisma.conversationBundle.create({
    data: { officeId, minutesPurchased: minutes, minutesRemaining: minutes, hours: Math.round(minutes / 60), amountCents: cents, stripePaymentIntent: stripePaymentIntent ?? null },
  });
}

const signupBonusRef = (officeId: string) => `promo:signup:${officeId}`;

/** Whether the office already received its (one-per-office, ever) sign-up bonus. */
export async function hasSignupBonusGrant(officeId: string): Promise<boolean> {
  const row = await prisma.conversationBundle.findUnique({ where: { stripePaymentIntent: signupBonusRef(officeId) }, select: { id: true } });
  return Boolean(row);
}

/** Sign-up-promo bonus minutes: a comp bundle ($0 cash, no commission) granted
 *  when access is activated during the promo window. The fixed per-office ref
 *  (unique column) makes it idempotent across webhook retries — including
 *  concurrent duplicate deliveries — AND caps it at one grant per office, ever
 *  (e.g. cancel → reactivate can't double-dip). */
export async function grantSignupBonusMinutes(officeId: string, minutes: number) {
  if (minutes <= 0) return null;
  const ref = signupBonusRef(officeId);
  try {
    return await prisma.conversationBundle.create({
      data: { officeId, minutesPurchased: minutes, minutesRemaining: minutes, hours: Math.round(minutes / 60), amountCents: 0, stripePaymentIntent: ref },
    });
  } catch (e) {
    if ((e as { code?: string })?.code === "P2002") return null; // already granted
    throw e;
  }
}

/** Account's token-purchase discount tier: annual 15% / monthly 8% / none 0% (config-driven). */
export async function accountTokenDiscountPct(officeId: string): Promise<number> {
  const { getPlatformConfig } = await import("@/lib/config");
  const cfg = await getPlatformConfig();
  const sub = await prisma.subscription.findUnique({ where: { officeId }, select: { status: true, plan: true } });
  if (!sub || sub.status !== "ACTIVE") return 0;
  return sub.plan === "ANNUAL" ? cfg.annualTokenDiscountPct : cfg.monthlyTokenDiscountPct;
}

/** Pre-session gate. Assessment calls are always allowed (free); practice/coach
 *  calls require a positive balance. */
export async function canStartSession(officeId: string, opts: { isAudit?: boolean } = {}): Promise<{ ok: boolean; remainingSeconds: number }> {
  if (opts.isAudit) return { ok: true, remainingSeconds: Number.POSITIVE_INFINITY };
  const b = await getMinuteBalance(officeId);
  return { ok: b.remainingSeconds > MIN_START_SECONDS, remainingSeconds: b.remainingSeconds };
}

/** Whether an office is a current client: Practice Access is on, or a renewal
 *  failed and Stripe is still retrying it (past due — the grace period; once
 *  Stripe gives up, the subscription is cancelled). Practice calls, voice
 *  coaching and buying tokens all need it — leftover tokens don't work without
 *  it. Activating is how an office becomes one, and a super admin can turn it
 *  on for a comp or trial account (Platform → the account → Activate). Demo
 *  accounts never pay — the SetMo team tops them up — so they always count. */
// A free trial (accounts SetMo staff set up — lib/trials) counts as current
// until it ends; after that the account reads "trial-ended" until it activates.
async function accessState(officeId: string): Promise<"current" | "lapsed" | "never" | "trial-ended"> {
  const o = await prisma.office.findUnique({
    where: { id: officeId },
    select: {
      isDemo: true,
      trialEndsAt: true,
      organization: { select: { isDemo: true, trialEndsAt: true } },
      subscription: { select: { status: true } },
    },
  });
  if (!o) return "never";
  if (o.isDemo || o.organization?.isDemo) return "current";
  const status = o.subscription?.status;
  if (status === "ACTIVE" || status === "PAST_DUE") return "current";
  const trialEnd = o.trialEndsAt ?? o.organization?.trialEndsAt ?? null;
  if (trialEnd && trialEnd.getTime() > Date.now()) return "current";
  if (o.subscription) return "lapsed";
  return trialEnd ? "trial-ended" : "never";
}

export async function hasCurrentAccess(officeId: string): Promise<boolean> {
  return (await accessState(officeId)) === "current";
}

/** Whether the location pays for Practice Access (or a super admin turned it
 *  on as a comp) — a free trial doesn't count. Buying tokens on their own needs
 *  this: a trial account activates (access plus tokens) instead. */
export async function hasPaidAccess(officeId: string): Promise<boolean> {
  const o = await prisma.office.findUnique({ where: { id: officeId }, select: { isDemo: true, organization: { select: { isDemo: true } }, subscription: { select: { status: true } } } });
  if (!o) return false;
  if (o.isDemo || o.organization?.isDemo) return true;
  return o.subscription?.status === "ACTIVE" || o.subscription?.status === "PAST_DUE";
}

/** Whether this office's people can start a practice call right now, and if not, why. */
export async function practiceAvailability(officeId: string): Promise<"open" | "never" | "lapsed" | "trial-ended" | "no-tokens"> {
  const state = await accessState(officeId);
  if (state !== "current") return state;
  return (await canStartSession(officeId)).ok ? "open" : "no-tokens";
}

/** Why this office's people can't start a practice call or a coaching session
 *  right now, or null if they can. Nobody is told to wait for a reset: tokens
 *  roll over until they're used, so the way back is adding more. */
export async function practiceBlockedMessage(officeId: string): Promise<string | null> {
  switch (await practiceAvailability(officeId)) {
    case "lapsed":
      return "Practice Access isn't on for this practice right now. An office admin can turn it back on from Billing.";
    case "never":
      return "SetMo isn't activated for this practice yet. An office admin can activate it from Billing to start practicing.";
    case "trial-ended":
      return "Your free trial has ended. An office admin can activate SetMo from Billing to keep practicing — your scores and any unused tokens are still here.";
    case "no-tokens":
      return "Your practice is out of tokens. An office admin can add more from Billing.";
    default:
      return null;
  }
}

// Auto top-up / low-minute alert thresholds (minutes remaining).
const ALERT_100 = 100;
const ALERT_60 = 60;
const AUTO_TOPUP_AT = 25;

/** Minutes in the office's most recent PAID purchase — what auto top-up re-buys.
 *  Comp bundles (promo bonuses, admin grants, credit payouts — amountCents 0)
 *  are excluded so a free grant never becomes an off-session charge amount. */
export async function lastPurchasedMinutes(officeId: string): Promise<number> {
  // null amountCents = legacy paid row (cashOf estimates those at list price too).
  const last = await prisma.conversationBundle.findFirst({
    where: { officeId, OR: [{ amountCents: null }, { amountCents: { gt: 0 } }] },
    orderBy: { purchasedAt: "desc" },
    select: { minutesPurchased: true },
  });
  return last?.minutesPurchased ?? 0;
}

/** Active office admins (incl. group admins) who should get billing alerts. */
export async function officeAdmins(officeId: string): Promise<{ id: string; email: string }[]> {
  const office = await prisma.office.findUnique({ where: { id: officeId }, select: { organizationId: true } });
  // Admin hats count only when scoped to THIS office / its group (a hat left over
  // from another office must not route this practice's billing alerts).
  const hats = [
    { role: "OFFICE_ADMIN" as const, scopeId: officeId },
    ...(office?.organizationId ? [{ role: "GROUP_ADMIN" as const, scopeId: office.organizationId }] : []),
  ];
  const admins = await prisma.user.findMany({
    where: {
      officeId,
      status: "ACTIVE",
      OR: [{ role: { in: ["OFFICE_ADMIN", "GROUP_ADMIN"] } }, { memberships: { some: { OR: hats } } }],
    },
    select: { id: true, email: true },
  });
  return admins;
}

/** Active super-admins — who tops up demo accounts. */
async function platformAdminEmails(): Promise<string[]> {
  const admins = await prisma.user.findMany({
    where: { status: "ACTIVE", OR: [{ role: "PLATFORM_ADMIN" }, { memberships: { some: { role: "PLATFORM_ADMIN" } } }] },
    select: { email: true },
  });
  return Array.from(new Set(admins.map((a) => a.email).filter(Boolean)));
}

/**
 * Run after a call consumes minutes (and as a daily sweep). Sends low-balance
 * alerts to admins at 100 and 60 minutes (so they have time to turn auto top-up
 * off), and — if auto top-up is on — auto-buys the last-purchased amount once the
 * balance dips below 25.
 */
export async function evaluateMinuteThresholds(officeId: string): Promise<void> {
  const office = await prisma.office.findUnique({
    where: { id: officeId },
    select: { id: true, name: true, isDemo: true, stripeCustomerId: true, autoTopUp: true, minuteAlertStage: true, lastAutoTopUpAt: true },
  });
  if (!office) return;

  const { remainingMin } = await getMinuteBalance(officeId);

  // Pool is healthy again → reset so a future drop re-alerts.
  if (remainingMin > ALERT_100) {
    if (office.minuteAlertStage !== 0) await prisma.office.update({ where: { id: officeId }, data: { minuteAlertStage: 0 } });
    return;
  }

  // A demo account never buys anything: no auto top-up, and the alert goes to the
  // SetMo team (who top it up by hand), once per dip.
  if (office.isDemo) {
    if (office.minuteAlertStage < 1) {
      const to = await platformAdminEmails();
      const { sendDemoMinuteLowEmail } = await import("@/lib/email");
      await sendDemoMinuteLowEmail({ to, practiceName: office.name, officeId, remaining: remainingMin }).catch(() => {});
      await prisma.office.update({ where: { id: officeId }, data: { minuteAlertStage: 1 } });
    }
    return;
  }

  // Auto top-up below 25 min — for a current client only. The charge is claimed
  // in one conditional update, so two calls scored at the same moment (or the
  // daily sweep alongside one) can't both charge the card; the claim holds for
  // 30 minutes while it lands.
  if (remainingMin < AUTO_TOPUP_AT && office.autoTopUp && office.stripeCustomerId && (await hasCurrentAccess(officeId))) {
    const amount = await lastPurchasedMinutes(officeId);
    if (amount > 0) {
      const claimedAt = new Date();
      const claim = await prisma.office.updateMany({
        where: { id: officeId, OR: [{ lastAutoTopUpAt: null }, { lastAutoTopUpAt: { lt: new Date(claimedAt.getTime() - 30 * 60 * 1000) } }] },
        data: { lastAutoTopUpAt: claimedAt },
      });
      if (claim.count === 1) {
        const { chargeMinutesAuto } = await import("@/lib/stripe");
        await chargeMinutesAuto({ officeId, customerId: office.stripeCustomerId, minutes: amount, claimKey: `${officeId}:${claimedAt.getTime()}` }).catch(async (e) => {
          const { captureError } = await import("@/lib/observability");
          captureError(e, { scope: "auto-topup", officeId });
        });
      }
    }
  }

  // Low-balance alerts: 100 first, then 60.
  let stage = office.minuteAlertStage;
  const alert = async (threshold: number) => {
    const admins = await officeAdmins(officeId);
    const to = Array.from(new Set(admins.map((a) => a.email).filter(Boolean)));
    if (!to.length) return;
    const { sendMinuteLowEmail } = await import("@/lib/email");
    await sendMinuteLowEmail({ to, practiceName: office.name, remaining: remainingMin, autoTopUp: office.autoTopUp, topUpMinutes: await lastPurchasedMinutes(officeId), threshold }).catch(() => {});
    // ...and on the phone, for admins who turned notifications on.
    const { pushToUsers } = await import("@/lib/push");
    await pushToUsers(admins.map((a) => a.id), {
      title: "Practice tokens running low",
      body: `${office.name} has ${Math.max(0, remainingMin * 10).toLocaleString()} tokens left${office.autoTopUp ? " — auto top-up is on." : ". Top up to keep your team practicing."}`,
      url: "/office/billing",
      tag: `tokens-${officeId}`,
    });
  };
  if (remainingMin <= ALERT_60 && stage < 2) { await alert(ALERT_60); stage = 2; }
  else if (remainingMin <= ALERT_100 && stage < 1) { await alert(ALERT_100); stage = 1; }
  if (stage !== office.minuteAlertStage) await prisma.office.update({ where: { id: officeId }, data: { minuteAlertStage: stage } });
}

/** Daily safety-net sweep: evaluate thresholds for every office that has bought minutes. */
export async function sweepMinuteThresholds(): Promise<{ checked: number }> {
  const offices = await prisma.office.findMany({ where: { bundles: { some: {} } }, select: { id: true } });
  for (const o of offices) await evaluateMinuteThresholds(o.id).catch(() => {});
  return { checked: offices.length };
}

// ===========================================================================
// GROUP / DSO COACH WALLET — the Setty Advisor voice for a group leader is
// metered against a PER-ORGANIZATION wallet (NOT an office pool):
//   • a free monthly voice allowance (config: groupFreeMinutesMonthly, default
//     120 min) that resets each calendar month (use-it-or-lose-it), then
//   • rolling PURCHASED tokens (OrgTokenBundle) that never reset.
// Consumption is derived from group-coach Session rows (organizationId set), so
// the balance can never drift. Extra tokens are sold to group admins at
// groupTokenDiscountPct off list (default 50%). They're prompted to add a card
// at GROUP_ALERT_MIN remaining; new sessions hard-block once the wallet is empty.
// ===========================================================================

// Remaining minutes at which group admins are nudged to add a card / buy more.
const GROUP_ALERT_MIN = 15;

export type OrgCoachBalance = {
  freePerMonth: number;
  freeUsedThisMonth: number;
  freeRemaining: number;
  purchasedTotal: number;
  purchasedRemaining: number;
  remainingMin: number;
  remainingSeconds: number;
  periodResetsOn: Date;
};

/** The group/DSO coach wallet balance: this month's free allowance + rolling purchased tokens, minus group-coach usage. */
export async function getOrgCoachBalance(orgId: string): Promise<OrgCoachBalance> {
  const cfg = await getPlatformConfig();
  const freePerMonth = cfg.groupFreeMinutesMonthly;

  const [sessions, purchases] = await Promise.all([
    prisma.session.findMany({
      where: { organizationId: orgId, isAudit: false, status: { not: "FAILED" }, durationSeconds: { not: null } },
      select: { startedAt: true, durationSeconds: true },
    }),
    prisma.orgTokenBundle.aggregate({ where: { organizationId: orgId }, _sum: { minutesPurchased: true } }),
  ]);

  const now = new Date();
  const monthKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}`;
  const curKey = monthKey(now);
  const byMonth = new Map<string, number>(); // calendar month → minutes consumed
  for (const s of sessions) byMonth.set(monthKey(s.startedAt), (byMonth.get(monthKey(s.startedAt)) ?? 0) + Math.round((s.durationSeconds ?? 0) / 60));

  const freeUsedThisMonth = byMonth.get(curKey) ?? 0;
  const freeRemaining = Math.max(0, freePerMonth - freeUsedThisMonth);

  // Purchased tokens are spent only on overflow past each month's free grant.
  let overflow = 0;
  for (const min of byMonth.values()) overflow += Math.max(0, min - freePerMonth);
  const purchasedTotal = purchases._sum.minutesPurchased ?? 0;
  const purchasedRemaining = Math.max(0, purchasedTotal - overflow);

  const remainingMin = freeRemaining + purchasedRemaining;
  return {
    freePerMonth,
    freeUsedThisMonth,
    freeRemaining,
    purchasedTotal,
    purchasedRemaining,
    remainingMin,
    remainingSeconds: Math.max(0, remainingMin * 60),
    periodResetsOn: new Date(now.getFullYear(), now.getMonth() + 1, 1),
  };
}

/** Pre-session gate for the group/DSO Setty Advisor voice. */
export async function canStartGroupCoach(orgId: string): Promise<{ ok: boolean; remainingSeconds: number }> {
  const b = await getOrgCoachBalance(orgId);
  return { ok: b.remainingSeconds > MIN_START_SECONDS, remainingSeconds: b.remainingSeconds };
}

/** The group/DSO token-purchase discount (off list), config-driven (default 50%). */
export async function groupTokenDiscountPct(): Promise<number> {
  return (await getPlatformConfig()).groupTokenDiscountPct;
}

/** Append purchased tokens to a group's rolling wallet. Pass `amountCents` for
 *  the actual (post-discount) cash; otherwise the 50%-off list price is used. */
export async function addOrgTokens(orgId: string, minutes: number, stripePaymentIntent?: string | null, amountCents?: number) {
  let cents = amountCents;
  if (cents == null) {
    const [pc, cfg] = await Promise.all([getPricingConfig(), getPlatformConfig()]);
    cents = Math.round(tokenQuote(minutesToTokens(minutes), pc, cfg.groupTokenDiscountPct).total * 100);
  }
  return prisma.orgTokenBundle.create({
    data: { organizationId: orgId, minutesPurchased: minutes, amountCents: cents, stripePaymentIntent: stripePaymentIntent ?? null },
  });
}

/** Active group admins for an org (for billing alerts). */
async function groupAdminEmails(orgId: string): Promise<string[]> {
  const admins = await prisma.user.findMany({
    where: { organizationId: orgId, status: "ACTIVE", OR: [{ role: "GROUP_ADMIN" }, { memberships: { some: { role: "GROUP_ADMIN" } } }] },
    select: { email: true },
  });
  return Array.from(new Set(admins.map((a) => a.email).filter(Boolean)));
}

/** Run after a group-coach call (and as a daily sweep): email group admins to add
 *  a card / buy more once the wallet falls to the alert threshold; reset above it. */
export async function evaluateOrgCoachThreshold(orgId: string): Promise<void> {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true, isDemo: true, coachAlertStage: true } });
  if (!org) return;
  const { remainingMin } = await getOrgCoachBalance(orgId);

  if (remainingMin > GROUP_ALERT_MIN) {
    if (org.coachAlertStage !== 0) await prisma.organization.update({ where: { id: orgId }, data: { coachAlertStage: 0 } });
    return;
  }
  if (org.coachAlertStage < 1) {
    // A demo group can't buy tokens, so its "wallet low" note goes to the SetMo
    // team (who top it up with a grant), never to the partner using the demo.
    const to = org.isDemo ? await platformAdminEmails() : await groupAdminEmails(orgId);
    if (to.length) {
      const { sendGroupCoachLowEmail } = await import("@/lib/email");
      await sendGroupCoachLowEmail({ to, orgName: org.isDemo ? `${org.name} (demo account)` : org.name, remaining: remainingMin }).catch(() => {});
    }
    await prisma.organization.update({ where: { id: orgId }, data: { coachAlertStage: 1 } });
  }
}

/** Daily safety-net sweep: evaluate the coach wallet for every group/DSO. */
export async function sweepOrgCoachThresholds(): Promise<{ checked: number }> {
  const orgs = await prisma.organization.findMany({ select: { id: true } });
  for (const o of orgs) await evaluateOrgCoachThreshold(o.id).catch(() => {});
  return { checked: orgs.length };
}

// ===========================================================================
// CALL-CENTER POOL — a call center's phone agents (setters shared across many
// served offices) all draw practice time from ONE pooled balance the call
// center funds (CallCenterBundle), NOT the served office's pool. Agent practice
// sessions carry `callCenterOrgId` (the call-center org), which excludes them
// from every office-pool query (see getMinuteBalance / platform officeStats).
// Purchased tokens roll over. (Auto top-up + low-balance alerts for the pool
// land in a later phase — the office machinery doesn't apply to it.)
// ===========================================================================

/** The call-center pooled practice balance: purchased CallCenterBundle minutes
 *  minus all its agents' practice-call consumption (across every served office). */
export async function getCallCenterBalance(orgId: string): Promise<{
  purchasedMin: number;
  usedMin: number;
  remainingMin: number;
  remainingSeconds: number;
  // To the exact 6-second token (the minutes above are rounded), for display:
  // the usage cards (lib/callcenter-usage) add up to usedTokens exactly.
  purchasedTokens: number;
  usedTokens: number;
  remainingTokens: number;
}> {
  const [purchases, used] = await Promise.all([
    prisma.callCenterBundle.aggregate({ where: { organizationId: orgId }, _sum: { minutesPurchased: true } }),
    // kind LIVE excluded: ingested real calls never draw down the call-center pool
    prisma.session.aggregate({ where: { callCenterOrgId: orgId, isAudit: false, kind: { not: "LIVE" }, status: { not: "FAILED" }, durationSeconds: { not: null } }, _sum: { durationSeconds: true } }),
  ]);
  const purchasedMin = purchases._sum.minutesPurchased ?? 0;
  const usedSeconds = used._sum.durationSeconds ?? 0;
  const usedMin = Math.round(usedSeconds / 60);
  const remainingMin = purchasedMin - usedMin;
  const purchasedTokens = purchasedMin * 10;
  const usedTokens = Math.round(usedSeconds / 6);
  return { purchasedMin, usedMin, remainingMin, remainingSeconds: Math.max(0, remainingMin * 60), purchasedTokens, usedTokens, remainingTokens: purchasedTokens - usedTokens };
}

/** Pre-session gate for a call-center agent's practice call (checks the pool). */
export async function canStartCallCenter(orgId: string): Promise<{ ok: boolean; remainingSeconds: number }> {
  const b = await getCallCenterBalance(orgId);
  return { ok: b.remainingSeconds > MIN_START_SECONDS, remainingSeconds: b.remainingSeconds };
}

/** Append purchased minutes to a call-center's pooled balance (one row per purchase). */
export async function addCallCenterMinutes(orgId: string, minutes: number, stripePaymentIntent?: string | null, amountCents?: number) {
  const cents = amountCents ?? Math.round(minuteQuote(minutes, await getPricingConfig()).total * 100);
  return prisma.callCenterBundle.create({
    data: { organizationId: orgId, minutesPurchased: minutes, amountCents: cents, stripePaymentIntent: stripePaymentIntent ?? null },
  });
}

/** The call-center org a phone agent belongs to (via their pod), or null. */
export async function callCenterOrgForAgent(userId: string): Promise<string | null> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { pod: { select: { organizationId: true } } } });
  return u?.pod?.organizationId ?? null;
}
