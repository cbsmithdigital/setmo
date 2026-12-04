"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";

// Two-step sign-in before real calls (they hold patient details). Supabase MFA
// with an authenticator app: the first time, scan a QR code and confirm a code;
// after that, a code whenever a session hasn't been through two-step yet.

type Step = { kind: "checking" } | { kind: "intro" } | { kind: "scan"; factorId: string; qr: string; secret: string } | { kind: "code"; factorId: string };

export function TwoStepGate({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<Step>({ kind: "checking" });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const { data } = await createClient().auth.mfa.listFactors();
      const ready = data?.totp?.find((f) => f.status === "verified");
      setStep(ready ? { kind: "code", factorId: ready.id } : { kind: "intro" });
    })();
  }, []);

  async function start() {
    setBusy(true);
    setErr(null);
    const supabase = createClient();
    // A setup that was started and never finished is cleared first.
    const { data: existing } = await supabase.auth.mfa.listFactors();
    for (const f of existing?.all ?? []) if (f.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: f.id });
    const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: `SetMo ${new Date().toISOString().slice(0, 16)}` });
    setBusy(false);
    if (error || !data) return setErr("Couldn't start two-step sign-in. Try again.");
    setStep({ kind: "scan", factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret });
  }

  async function confirm(factorId: string) {
    setBusy(true);
    setErr(null);
    const { error } = await createClient().auth.mfa.challengeAndVerify({ factorId, code: code.replace(/\s/g, "") });
    setBusy(false);
    if (error) return setErr("That code didn't work. Codes change every 30 seconds; try the current one.");
    onDone();
  }

  const box = { maxWidth: 460, margin: "0 auto" };
  if (step.kind === "checking") return <div className="card card-pad muted" style={box}>Checking your sign-in…</div>;
  return (
    <div className="card card-pad" style={box}>
      <h3 style={{ fontSize: 18, marginBottom: 6 }}>Two-step sign-in</h3>
      {step.kind === "intro" && (
        <>
          <p className="muted" style={{ fontSize: 13.5, marginBottom: 14 }}>Real calls include patient details, so they need two-step sign-in: a 6-digit code from an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password...) each time you sign in.</p>
          <button className="btn btn-primary" onClick={start} disabled={busy}>{busy ? "One moment…" : "Set it up"}</button>
        </>
      )}
      {step.kind === "scan" && (
        <>
          <p className="muted" style={{ fontSize: 13.5, marginBottom: 10 }}>Scan this with your authenticator app, then enter the 6-digit code it shows.</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={step.qr} alt="QR code for your authenticator app" width={180} height={180} style={{ background: "#fff", borderRadius: 8, padding: 8, display: "block", marginBottom: 8 }} />
          <p className="muted" style={{ fontSize: 12, marginBottom: 12, wordBreak: "break-all" }}>Can&apos;t scan it? Enter this key instead: <code>{step.secret}</code></p>
        </>
      )}
      {step.kind === "code" && <p className="muted" style={{ fontSize: 13.5, marginBottom: 12 }}>Enter the 6-digit code from your authenticator app.</p>}
      {(step.kind === "scan" || step.kind === "code") && (
        <div style={{ display: "flex", gap: 8 }}>
          <input className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" style={{ maxWidth: 140, letterSpacing: ".2em" }} />
          <button className="btn btn-primary" onClick={() => confirm(step.factorId)} disabled={busy || code.replace(/\s/g, "").length < 6}>{busy ? "Checking…" : "Continue"}</button>
        </div>
      )}
      {err && <p style={{ fontSize: 12.5, color: "var(--amber)", marginTop: 10 }}>{err}</p>}
    </div>
  );
}
