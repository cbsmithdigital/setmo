import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";

// A floor manager runs one or more pods: their home pod (User.callCenterPodId)
// plus any extra pods, kept as Membership rows (role CALL_CENTER_MANAGER, scope
// POD, scopeId = the pod's id). Those rows only place a manager over a pod; they
// never grant a role (auth.ts leaves POD memberships out of the role list). A
// phone agent belongs to exactly one pod: their callCenterPodId.

type PodHolder = {
  role: string;
  callCenterPodId: string | null;
  memberships?: { role: string; scopeType: string; scopeId: string | null }[];
};

/** Pod ids from the person's own record, home pod first. Not checked against
 *  their call center: use managerPodIds for anything that reads data. */
export function heldPodIds(u: PodHolder): string[] {
  const extra =
    u.role === "CALL_CENTER_MANAGER"
      ? (u.memberships ?? []).filter((m) => m.scopeType === "POD" && m.role === "CALL_CENTER_MANAGER" && m.scopeId).map((m) => m.scopeId as string)
      : [];
  return [...new Set([...(u.callCenterPodId ? [u.callCenterPodId] : []), ...extra])];
}

/** The pods someone runs (a floor manager) or belongs to (an agent), checked
 *  against their call center so a pod from another center never counts. Home
 *  pod first. */
export async function managerPodIds(u: PodHolder & { organizationId: string | null }): Promise<string[]> {
  const ids = heldPodIds(u);
  if (!ids.length || !u.organizationId) return [];
  const pods = await prisma.pod.findMany({ where: { id: { in: ids }, organizationId: u.organizationId }, select: { id: true } });
  const ok = new Set(pods.map((p) => p.id));
  return ids.filter((id) => ok.has(id));
}

/** Every membership that places someone in a call center: a floor manager's
 *  pods, or a center-wide hat (the demo seed gives its senior one). Cleared
 *  whenever someone's call-center role or pods change, so nothing left behind
 *  can hand back an old role. */
export const CALL_CENTER_MEMBERSHIPS: Prisma.MembershipWhereInput = {
  OR: [{ scopeType: { in: ["POD", "CALL_CENTER"] } }, { role: { in: ["CALL_CENTER_ADMIN", "CALL_CENTER_MANAGER"] } }],
};

/** "North", "North and South", "North, South and East". */
export function podsLabel(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
