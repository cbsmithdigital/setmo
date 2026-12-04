import { z } from "zod";
import { getPlatformActor } from "@/lib/auth";
import { logAdminAction } from "@/lib/platform";
import { error, json } from "@/lib/api";
import {
  SettingsInput, createRealCallKey, newGhlWebhook, revokeRealCallKey, saveRealCallSettings, syncRealCallAccount, isRealCallsConnected,
  connectCallRail, refreshCallRail, disconnectCallRail, saveCallRailOffices,
} from "@/lib/realcalls";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), accountId: z.string().min(1), settings: SettingsInput }),
  z.object({ action: z.literal("create_key"), accountId: z.string().min(1), label: z.string().max(80) }),
  z.object({ action: z.literal("revoke_key"), accountId: z.string().min(1), keyId: z.string().min(1) }),
  z.object({ action: z.literal("new_ghl_webhook"), accountId: z.string().min(1) }),
  z.object({ action: z.literal("sync"), accountId: z.string().min(1) }),
  z.object({ action: z.literal("callrail_connect"), accountId: z.string().min(1), callrailAccountId: z.string().min(1).max(64), apiKey: z.string().min(16).max(200) }),
  z.object({ action: z.literal("callrail_refresh"), accountId: z.string().min(1) }),
  z.object({ action: z.literal("callrail_disconnect"), accountId: z.string().min(1) }),
  z.object({ action: z.literal("callrail_offices"), accountId: z.string().min(1), offices: z.record(z.string(), z.string().nullable()) }),
]);

// POST /api/platform/realcalls — a platform super-admin sets up an account's real
// calls: settings + BAA record, Calls API keys, the GHL webhook link, CallRail,
// sync to the box. Keys and webhook secrets come back once and are never stored
// or logged. A CallRail API key goes straight on to the box and isn't kept here.
export async function POST(req: Request) {
  const actor = await getPlatformActor();
  if (!actor || actor.role !== "PLATFORM_ADMIN") return error("Super admins only", 403);
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return error("Check the fields and try again.", 422);
  const b = parsed.data;
  try {
    let once: { key?: string; webhookUrl?: string } = {};
    let callrail: Awaited<ReturnType<typeof refreshCallRail>> | undefined;
    let summary: string;
    if (b.action === "save") {
      await saveRealCallSettings(b.accountId, b.settings);
      summary = `Real calls ${b.settings.enabled ? "on" : "off"}${b.settings.baaSignedAt ? `, BAA ${b.settings.baaSignedAt}` : ""}`;
    } else if (b.action === "create_key") {
      once = { key: await createRealCallKey(b.accountId, b.label) };
      summary = `New real-call API key "${b.label || "Calls API"}"`;
    } else if (b.action === "revoke_key") {
      await revokeRealCallKey(b.accountId, b.keyId);
      summary = "Revoked a real-call API key";
    } else if (b.action === "new_ghl_webhook") {
      once = { webhookUrl: await newGhlWebhook(b.accountId) };
      summary = "New GHL webhook link for real calls";
    } else if (b.action === "callrail_connect") {
      const r = await connectCallRail(b.accountId, { callrailAccountId: b.callrailAccountId, apiKey: b.apiKey });
      summary = `Connected CallRail account ${b.callrailAccountId.trim()} (${r.companies} compan${r.companies === 1 ? "y" : "ies"})`;
    } else if (b.action === "callrail_refresh") {
      callrail = await refreshCallRail(b.accountId);
      summary = "Checked the CallRail connection";
    } else if (b.action === "callrail_disconnect") {
      await disconnectCallRail(b.accountId);
      summary = "Disconnected CallRail";
    } else if (b.action === "callrail_offices") {
      await saveCallRailOffices(b.accountId, b.offices);
      summary = "Matched CallRail companies to offices";
    } else {
      summary = "Synced real-call settings";
    }
    const sync = isRealCallsConnected() ? await syncRealCallAccount(b.accountId) : { ok: false, error: "Real calls aren't connected yet (saved here; it syncs once the box is deployed)" };
    await logAdminAction(actor, { action: `realcalls.${b.action}`, summary, targetType: "account", targetId: b.accountId });
    return json({ ok: true, ...once, ...(callrail ? { callrail } : {}), synced: sync.ok, syncError: sync.error ?? null });
  } catch (e) {
    return error(e instanceof Error ? e.message : "Couldn't save that", 422);
  }
}
