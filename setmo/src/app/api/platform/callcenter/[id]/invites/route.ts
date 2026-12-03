import { prisma } from "@/lib/db";
import { getPlatformActor } from "@/lib/auth";
import { resendInvite } from "@/lib/invites";
import { logAdminAction } from "@/lib/platform";
import { personName } from "@/lib/format";
import { error, json } from "@/lib/api";

// About a second per person (mint a link, send the email, a short gap), so a
// whole center's worth needs more than the default function time.
export const maxDuration = 300;

const GAP_MS = 300; // keeps a big batch under the email provider's per-second limit

// POST /api/platform/callcenter/:id/invites: email a fresh invite to everyone
// in this call center who hasn't set up their account yet. Runs in production
// (where the email keys live), so a center built out ahead of time gets all its
// invites in one click instead of a Resend invite click per person.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getPlatformActor();
  if (!actor) return error("Forbidden", 403);
  const { id } = await params;
  const org = await prisma.organization.findFirst({ where: { id, type: "CALL_CENTER" }, select: { id: true, name: true } });
  if (!org) return error("Call center not found", 404);

  const pending = await prisma.user.findMany({
    where: {
      organizationId: org.id,
      status: "INVITED",
      role: { in: ["CALL_CENTER_ADMIN", "CALL_CENTER_MANAGER", "SETTER"] },
      NOT: { email: { endsWith: "@prospect.setmo" } },
    },
    select: { email: true },
    orderBy: { createdAt: "asc" },
  });
  if (pending.length === 0) return json({ ok: true, sent: 0, notSent: [] });

  const actorUser = await prisma.user.findUnique({ where: { id: actor.id }, select: { firstName: true, lastName: true } });
  const inviterName = personName(actorUser?.firstName, actorUser?.lastName) || "The SetMo team";
  const origin = process.env.NEXT_PUBLIC_APP_URL ?? new URL(req.url).origin;

  let sent = 0;
  const notSent: string[] = [];
  for (const [i, u] of pending.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, GAP_MS));
    const r = await resendInvite({ email: u.email, contextName: org.name, inviterName, origin }).catch(() => ({ ok: false, previewLink: undefined }));
    // A preview link back means the email didn't go out (email off, or the send failed).
    if (r.ok && !r.previewLink) sent++;
    else notSent.push(u.email);
  }

  await logAdminAction(actor, {
    action: "callcenter.send_invites",
    summary: `Sent invites to ${sent} of ${pending.length} people at ${org.name}`,
    targetType: "organization",
    targetId: org.id,
    detail: { sent, notSent },
  });
  return json({ ok: true, sent, notSent });
}
