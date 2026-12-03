import { prisma } from "@/lib/db";

// "Invited" means someone hasn't joined yet: they get invite reminders, and the
// call-center team views count only people who have joined. The welcome page
// (/invite) marks people joined when they finish it, but someone who gets in
// another way (most often "Forgot password" on the sign-in page) never sees it,
// and stayed "invited" while using SetMo every day.
//
// A signed-in person who has chosen a password has joined. Two kinds of people
// stay invited and finish on the welcome page instead: someone who opened their
// invite link but hasn't chosen a password yet, and an account owner who still
// has to agree to the Terms there.

/** Marks an invited person joined (ACTIVE) once they have a password and owe no
 *  Terms. Returns true when it changed them. */
export async function markJoinedIfReady(userId: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ has_password: boolean; terms_owed: boolean }[]>`
    SELECT (encrypted_password IS NOT NULL AND encrypted_password <> '') AS has_password,
           (COALESCE((raw_app_meta_data->>'terms_required')::boolean, false)
             AND raw_app_meta_data->>'terms_accepted_at' IS NULL) AS terms_owed
    FROM auth.users
    WHERE id = ${userId}::uuid`;
  const login = rows[0];
  if (!login?.has_password || login.terms_owed) return false;
  const res = await prisma.user.updateMany({ where: { id: userId, status: "INVITED" }, data: { status: "ACTIVE" } });
  return res.count > 0;
}
