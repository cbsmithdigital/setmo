import { prisma } from "@/lib/db";
import { logAdminAction } from "@/lib/platform";
import { sendRoleChangedEmail } from "@/lib/email";
import { personName } from "@/lib/format";
import { captureError } from "@/lib/observability";
import { heldPodIds, managerPodIds, podsLabel, CALL_CENTER_MEMBERSHIPS } from "@/lib/callcenter-pods";

// Changing a call-center person's role, and where they sit (pods, practices).
//
// Who may do what:
//  - a senior manager (CALL_CENTER_ADMIN) and SetMo platform staff: anyone in the
//    center, to any of the three roles, with any pods and practices;
//  - a floor manager: only make a phone agent in a pod they run a floor manager
//    (the new manager keeps that pod; a senior manager can add more).
// Guardrails: nobody changes their own role, a center always keeps a senior
// manager, every change goes to the admin log, and the person (once they've
// joined) gets an email about their new role.
//
// What moves with the person: nothing they did. Calls, scores, coaching and
// saved calls key on their user id, so their history stays theirs, and their
// menu and home page follow the new role on their next page load.

export const CC_ROLES = ["SETTER", "CALL_CENTER_MANAGER", "CALL_CENTER_ADMIN"] as const;
export type CcRole = (typeof CC_ROLES)[number];
export const CC_ROLE_LABEL: Record<CcRole, string> = {
  SETTER: "Phone agent",
  CALL_CENTER_MANAGER: "Floor manager",
  CALL_CENTER_ADMIN: "Senior manager",
};

export type RoleActor = {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  role: string;
  activeRole: string;
  organizationId: string | null;
  callCenterPodId: string | null;
  memberships?: { role: string; scopeType: string; scopeId: string | null }[];
};

type Result = { ok: true; changed: boolean; message: string } | { ok: false; error: string; status: number };

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

export async function changeCallCenterRole(opts: {
  actor: RoleActor;
  orgId: string; // the center being managed (already checked for this actor)
  targetId: string;
  role: CcRole;
  podIds?: string[]; // floor manager: the pods they run; phone agent: their one pod
  officeIds?: string[]; // phone agent: the practices they call for
  origin: string;
}): Promise<Result> {
  const { actor, orgId, role } = opts;
  const target = await prisma.user.findFirst({
    where: { id: opts.targetId, organizationId: orgId, role: { in: [...CC_ROLES] } },
    select: {
      id: true, email: true, firstName: true, lastName: true, role: true, status: true, callCenterPodId: true,
      memberships: { where: { scopeType: "POD" }, select: { role: true, scopeType: true, scopeId: true } },
      agentOffices: { select: { officeId: true } },
    },
  });
  if (!target) return { ok: false, error: "That person isn't in this call center.", status: 404 };
  if (target.id === actor.id) return { ok: false, error: "You can't change your own role. Ask another senior manager.", status: 403 };
  if (target.status === "DISABLED") return { ok: false, error: "This person is deactivated.", status: 422 };

  const from = target.role as CcRole;
  const fromPods = heldPodIds(target);
  const fromOffices = target.agentOffices.map((a) => a.officeId);
  const centerPods = await prisma.pod.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "asc" }, select: { id: true, name: true } });
  const podName = new Map(centerPods.map((p) => [p.id, p.name]));

  // Where they'll sit: pods (home pod first) and, for an agent, practices.
  let pods: string[];
  if (actor.activeRole === "CALL_CENTER_ADMIN" || actor.activeRole === "PLATFORM_ADMIN") {
    if (role === "CALL_CENTER_ADMIN") {
      pods = []; // sees the whole center
    } else {
      if (opts.podIds?.some((id) => !podName.has(id))) return { ok: false, error: "That pod isn't in this call center.", status: 422 };
      let wanted = [...new Set(opts.podIds ?? (from === role ? fromPods : target.callCenterPodId ? [target.callCenterPodId] : []))];
      if (role === "SETTER" && wanted.length > 1) return { ok: false, error: "A phone agent works in one pod.", status: 422 };
      if (!wanted.length) {
        return { ok: false, error: role === "SETTER" ? "Pick the pod this agent works in." : "Pick at least one pod for this floor manager.", status: 422 };
      }
      // Their current home pod stays home while it's still one of theirs.
      if (target.callCenterPodId && wanted.includes(target.callCenterPodId)) wanted = [target.callCenterPodId, ...wanted.filter((id) => id !== target.callCenterPodId)];
      pods = wanted;
    }
  } else if (actor.activeRole === "CALL_CENTER_MANAGER") {
    const mine = await managerPodIds(actor);
    if (from !== "SETTER" || role !== "CALL_CENTER_MANAGER" || !target.callCenterPodId || !mine.includes(target.callCenterPodId)) {
      return { ok: false, error: "Floor managers can make a phone agent in their own pods a floor manager. Ask a senior manager for other changes.", status: 403 };
    }
    pods = [target.callCenterPodId];
  } else {
    return { ok: false, error: "Call-center managers only.", status: 403 };
  }

  let offices: string[] | null = null; // null: leave their practice list alone
  if (role === "SETTER") {
    const inPod = new Set((await prisma.office.findMany({ where: { servedByPodId: pods[0] }, select: { id: true } })).map((o) => o.id));
    if (opts.officeIds) {
      if (opts.officeIds.some((id) => !inPod.has(id))) return { ok: false, error: "Pick practices this pod calls for.", status: 422 };
      offices = [...new Set(opts.officeIds)];
    } else {
      // Default: what they had in this pod before, else every practice the pod serves.
      const kept = fromOffices.filter((id) => inPod.has(id));
      offices = kept.length ? kept : [...inPod];
    }
  }

  // A center always keeps someone who can manage it.
  if (from === "CALL_CENTER_ADMIN" && role !== "CALL_CENTER_ADMIN") {
    const others = await prisma.user.count({ where: { organizationId: orgId, role: "CALL_CENTER_ADMIN", status: { not: "DISABLED" }, id: { not: target.id } } });
    if (!others) return { ok: false, error: "A call center needs at least one senior manager. Make someone else a senior manager first.", status: 422 };
  }

  const samePlace = (pods[0] ?? null) === (fromPods[0] ?? null) && sameSet(pods, fromPods) && (offices === null || sameSet(offices, fromOffices));
  if (role === from && samePlace) return { ok: true, changed: false, message: "Nothing to change." };

  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: target.id }, data: { role, callCenterPodId: pods[0] ?? null } });
    // Extra pods are POD memberships; only a floor manager keeps any. Any other
    // call-center hat goes too, so the old role can't come back.
    await tx.membership.deleteMany({ where: { userId: target.id, ...CALL_CENTER_MEMBERSHIPS } });
    if (role === "CALL_CENTER_MANAGER" && pods.length > 1) {
      await tx.membership.createMany({ data: pods.slice(1).map((podId) => ({ userId: target.id, role: "CALL_CENTER_MANAGER" as const, scopeType: "POD" as const, scopeId: podId })) });
    }
    // An agent's practices. Other roles keep theirs untouched (unused while they
    // manage), so moving someone back to agent can offer them again.
    if (offices) {
      await tx.agentOffice.deleteMany({ where: { userId: target.id } });
      if (offices.length) await tx.agentOffice.createMany({ data: offices.map((officeId) => ({ userId: target.id, officeId })) });
    }
  });

  const isStaff = actor.activeRole === "PLATFORM_ADMIN";
  const targetName = personName(target.firstName, target.lastName) || target.email;
  const actorName = isStaff ? "The SetMo team" : personName(actor.firstName, actor.lastName) || actor.email || "A manager";
  const where = podsLabel(pods.map((id) => podName.get(id) ?? "a pod"));
  const roleChanged = role !== from;
  const message = !roleChanged
    ? `${targetName} now ${role === "SETTER" ? "works in" : "runs"} ${where}.`
    : `${targetName} is now a ${CC_ROLE_LABEL[role].toLowerCase()}${role === "CALL_CENTER_ADMIN" ? "" : ` (${where})`}.`;

  await logAdminAction(
    { id: actor.id, email: actor.email },
    {
      action: "callcenter.role",
      targetType: "user",
      targetId: target.id,
      summary: roleChanged
        ? `${actorName} changed ${targetName} from ${CC_ROLE_LABEL[from].toLowerCase()} to ${CC_ROLE_LABEL[role].toLowerCase()}`
        : `${actorName} changed where ${targetName} works: ${where}`,
      detail: { orgId, by: actor.activeRole, from: { role: from, podIds: fromPods, officeIds: fromOffices }, to: { role, podIds: pods, officeIds: offices ?? fromOffices } },
    },
  ).catch((e) => captureError(e, { scope: "callcenter-role-log" }));

  if (roleChanged && target.status === "ACTIVE") {
    const center = await prisma.organization.findUnique({ where: { id: orgId }, select: { name: true } });
    const centerName = center?.name ?? "your call center";
    const what =
      role === "CALL_CENTER_ADMIN"
        ? `You can now see every pod, agent and practice in ${centerName}, manage your team, and handle billing.`
        : role === "CALL_CENTER_MANAGER"
          ? `You can now see the agents in ${where}: their scores, calls and progress, so you can coach them. You can still practice too.`
          : "Your home page now shows your own practice calls, scores and progress. Start a practice call any time.";
    await sendRoleChangedEmail({ to: target.email, firstName: target.firstName, centerName, roleLabel: CC_ROLE_LABEL[role], what, changedBy: actorName, link: `${opts.origin}/go` }).catch(() => false);
  }

  return { ok: true, changed: true, message };
}
