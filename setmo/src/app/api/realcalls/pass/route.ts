import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { issueViewerPass } from "@/lib/realcalls";

// GET /api/realcalls/pass — a short-lived pass (10 minutes) the browser uses to
// load real calls straight from the box. Needs two-step sign-in; never issued
// while viewing as someone. The pass carries ids only, no patient data. Never cached.
export const dynamic = "force-dynamic";

export async function GET() {
  const noStore = { "cache-control": "no-store" };
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: noStore });
  const r = await issueViewerPass(user);
  if (!r.ok) return NextResponse.json({ error: r.error, ...(r.needsMfa ? { needsMfa: true } : {}) }, { status: r.status, headers: noStore });
  return NextResponse.json({ pass: r.pass, apiUrl: r.apiUrl, expiresIn: r.expiresIn, role: r.role, offices: r.offices, staff: r.staff }, { headers: noStore });
}
