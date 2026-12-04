import { json } from "@/lib/api";
import { recordNumbers } from "@/lib/realcalls";

// POST /api/realcalls/numbers — the box's hourly staff-level numbers (signed with
// the shared HMAC secret): graded real calls and average scores per staff
// member. No call words, outcomes, call types or times.
export async function POST(req: Request) {
  const r = await recordNumbers(req);
  return json(r.body, r.status);
}
