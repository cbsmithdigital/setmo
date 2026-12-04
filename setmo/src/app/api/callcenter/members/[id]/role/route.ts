import { z } from "zod";
import { getCurrentUser, getActiveRole } from "@/lib/auth";
import { resolveManagedOrgId } from "@/lib/callcenter-admin";
import { changeCallCenterRole } from "@/lib/callcenter-roles";
import { error, json } from "@/lib/api";
import { withinLimits, tooMany, HOUR } from "@/lib/rate-limit";

const Body = z.object({
  role: z.enum(["SETTER", "CALL_CENTER_MANAGER", "CALL_CENTER_ADMIN"]),
  podIds: z.array(z.string().min(1)).max(50).optional(), // floor manager: pods they run; agent: their one pod
  officeIds: z.array(z.string().min(1)).max(500).optional(), // agent: practices they call for
  orgId: z.string().optional(), // platform super-admin only
});

// POST /api/callcenter/members/:id/role — change a call-center person's role, and
// their pods / practices. A senior manager (or a platform super-admin passing
// orgId) can make any change; a floor manager can make a phone agent in a pod
// they run a floor manager. The rules live in lib/callcenter-roles.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return error("Unauthorized", 401);
  const { id } = await params;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return error("Check the fields and try again.", 422);

  const activeRole = getActiveRole(user);
  const orgId = activeRole === "CALL_CENTER_MANAGER" ? user.organizationId : await resolveManagedOrgId(activeRole, user.organizationId, parsed.data.orgId);
  if (!orgId) return error("Call-center managers only", 403);

  if (activeRole !== "PLATFORM_ADMIN") {
    const limit = await withinLimits([{ key: `cc-roles:${user.id}`, limit: 60, windowSeconds: HOUR }]);
    if (!limit.ok) return tooMany(limit.retryAfter, "That's a lot of changes in a short time. Please wait a little and try again.");
  }

  const origin = process.env.NEXT_PUBLIC_APP_URL ?? new URL(req.url).origin;
  const res = await changeCallCenterRole({
    actor: { ...user, activeRole },
    orgId,
    targetId: id,
    role: parsed.data.role,
    podIds: parsed.data.podIds,
    officeIds: parsed.data.officeIds,
    origin,
  });
  if (!res.ok) return error(res.error, res.status);
  return json(res);
}
