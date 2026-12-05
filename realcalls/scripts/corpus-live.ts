// Runs the role-play calls (made-up details only) through the masking engine
// with the REAL Amazon Comprehend detector in the box's account, and reports
// any planted detail that leaks or any line grading needs that got masked.
// Never run it on real calls.
//
//   AWS_PROFILE=realcalls-admin pnpm corpus:live
//
// Uses the default AWS credential chain (an SSO profile works) in us-east-1.
import { ComprehendClient } from "@aws-sdk/client-comprehend";
import { comprehendDetector } from "../src/aws/comprehend";
import { CASES } from "../src/mask/corpus";
import { maskCall } from "../src/mask/engine";
import { unmaskTurns } from "../src/mask/unmask";
import type { Turn } from "../src/mask/types";

async function main() {
  const detector = comprehendDetector(new ComprehendClient({ region: process.env.AWS_REGION ?? "us-east-1" }));
  let failed = 0;
  for (const c of CASES) {
    const turns: Turn[] = c.turns.map(([speaker, text]) => ({ speaker, text }));
    const r = await maskCall(turns, { caller: c.caller, keep: c.keep, detector, language: c.language });
    const masked = r.turns.map((t) => t.text).join("\n");
    const leaked = c.mustMask.filter((s) => masked.toLowerCase().includes(s.toLowerCase()));
    const lost = c.mustKeep.filter((s) => !masked.includes(s));
    const restored = JSON.stringify(unmaskTurns(r.turns, r.key).map((t) => t.text)) === JSON.stringify(turns.map((t) => t.text));
    const ok = !leaked.length && !lost.length && restored;
    if (!ok) failed++;
    console.log(`${ok ? "OK  " : "FAIL"} ${c.name}`);
    if (leaked.length) console.log(`     leaked: ${JSON.stringify(leaked)}`);
    if (lost.length) console.log(`     over-masked: ${JSON.stringify(lost)}`);
    if (!restored) console.log("     the key did not restore the call exactly");
    if (!ok) console.log(`     masked call (made-up details):\n${masked.replace(/^/gm, "       ")}`);
  }
  console.log(`\n${CASES.length - failed}/${CASES.length} role-play calls clean with real Comprehend`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error(e instanceof Error ? `${e.name}: ${e.message}` : e);
  process.exitCode = 2;
});
