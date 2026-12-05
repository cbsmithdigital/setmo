// Role-play calls with planted fake details: everything personal must be
// masked, everything grading needs must stay, and the key must restore each
// call exactly. All names, numbers and addresses here are made up. The
// stand-in detector flags only free-floating names and cities, the part Amazon
// Comprehend covers in the box; everything else is the rules' job.
import { test } from "node:test";
import assert from "node:assert/strict";
import { maskCall } from "./engine";
import { unmaskTurns } from "./unmask";
import type { PiiDetector, Turn } from "./types";
import { CASES, CITIES } from "./corpus";

const detectorFor = (names: string[]): PiiDetector => ({
  async detect(text) {
    return names.flatMap((n) => [...text.matchAll(new RegExp(`\\b${n}\\b`, "g"))].map((m) => ({ type: /^[A-Z][a-z]+$/.test(n) && CITIES.includes(n) ? "ADDRESS" : "NAME", start: m.index!, end: m.index! + n.length, score: 0.97 })));
  },
});

for (const c of CASES) {
  test(`role-play: ${c.name}`, async () => {
    const turns: Turn[] = c.turns.map(([speaker, text]) => ({ speaker, text }));
    const r = await maskCall(turns, { caller: c.caller, keep: c.keep, detector: c.detected ? detectorFor(c.detected) : null, language: c.language });
    const masked = r.turns.map((t) => t.text).join("\n");
    const leaks = c.mustMask.filter((s) => masked.toLowerCase().includes(s.toLowerCase()));
    assert.deepEqual(leaks, [], `leaked:\n${masked}`);
    const lost = c.mustKeep.filter((s) => !masked.includes(s));
    assert.deepEqual(lost, [], `over-masked:\n${masked}`);
    assert.deepEqual(unmaskTurns(r.turns, r.key).map((t) => t.text), turns.map((t) => t.text));
  });
}
