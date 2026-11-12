"use client";

import { useSyncExternalStore } from "react";
import { detectMicBrowser, MIC_HELP, type MicBrowser } from "@/lib/mic-help";

// The browser doesn't change under a call: read it once.
let browserCache: MicBrowser | null = null;
function readBrowser(): MicBrowser {
  if (!browserCache) browserCache = detectMicBrowser(navigator.userAgent, navigator.maxTouchPoints ?? 0);
  return browserCache;
}
const noSubscribe = () => () => {};
const serverBrowser = (): MicBrowser => "other";

/** "How to turn on your mic": the steps for the browser the trainee is in. */
export function MicHelp() {
  const help = MIC_HELP[useSyncExternalStore(noSubscribe, readBrowser, serverBrowser)];
  return (
    <div className="card card-pad" style={{ textAlign: "left", marginBottom: 22, fontSize: 14, color: "var(--text-2)" }}>
      <b style={{ display: "block", color: "var(--text)" }}>How to turn on your mic</b>
      <span className="muted" style={{ display: "block", fontSize: 12.5, marginBottom: 10 }}>
        Steps for {help.label}
      </span>
      <ol style={{ paddingLeft: 18, display: "grid", gap: 6 }}>
        {help.steps.map((step) => (
          <li key={step}>{withBold(step)}</li>
        ))}
      </ol>
      {help.fallback && <p style={{ marginTop: 10, fontSize: 13 }}>{withBold(help.fallback)}</p>}
    </div>
  );
}

/** "Tap **aA** in the bar" → "Tap <b>aA</b> in the bar". */
function withBold(text: string) {
  return text.split("**").map((part, i) =>
    i % 2 ? (
      <b key={i} style={{ color: "var(--text)" }}>
        {part}
      </b>
    ) : (
      part
    )
  );
}
