"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// Platform → Call centers → a center → Users: email a fresh invite to everyone
// who hasn't set up their account yet, in one click.
export function SendAllInvitesButton({ orgId, count }: { orgId: string; count: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  if (count === 0) return null;

  async function send() {
    const who = count === 1 ? "the 1 person who hasn't" : `the ${count} people who haven't`;
    if (!window.confirm(`Email a fresh invite to ${who} set up their account yet?`)) return;
    setBusy(true);
    const res = await fetch(`/api/platform/callcenter/${orgId}/invites`, { method: "POST" });
    const j = (await res.json().catch(() => ({}))) as { sent?: number; notSent?: string[]; error?: string };
    if (!res.ok) {
      window.alert(j.error ?? "Couldn't send the invites. Try again.");
    } else if (j.notSent?.length) {
      window.alert(`Sent ${j.sent ?? 0} of ${(j.sent ?? 0) + j.notSent.length} invites. These didn't go out, so use Resend invite next to each:\n\n${j.notSent.join("\n")}`);
    } else {
      window.alert(`Sent ${j.sent ?? 0} ${j.sent === 1 ? "invite" : "invites"}.`);
    }
    router.refresh();
    setBusy(false);
  }

  return (
    <button className="btn btn-primary" disabled={busy} onClick={send} style={{ marginLeft: "auto", padding: "6px 12px", fontSize: 12.5 }}>
      {busy ? `Sending ${count === 1 ? "1 invite" : `${count} invites`}…` : `Send all invites (${count})`}
    </button>
  );
}
