// Copies SetMo's call-type rubrics into the box, so real calls are graded with
// exactly the rubrics practice calls use. Run from realcalls/ after changing a
// pack in SetMo:   pnpm rubrics:export     (pnpm rubrics:check to verify)
//
// It loads SetMo's own pack registry and its "good call" wording function, so
// the text the box sends the grader matches the practice scorer's word for word.
import { readFileSync, writeFileSync } from "node:fs";
import { packFor, rubricForService } from "../../setmo/src/lib/packs/registry";
import { goodCallSection } from "../../setmo/src/lib/scorer";

const SERVICES = ["IMPLANT", "DENTURE", "COSMETIC", "ORTHO", "WISDOM", "GENERAL"] as const;

const services: Record<string, unknown> = {};
for (const s of SERVICES) {
  const pack = packFor(s);
  const rubric = rubricForService(s);
  services[s] = {
    name: pack?.name ?? s,
    rubricId: rubric.id,
    family: rubric.family,
    label: rubric.goodCall?.label ?? null,
    callAbout: pack?.callAbout ?? null,
    appointment: pack?.appointment ?? null,
    skills: rubric.skills.map(({ key, name, tier, guide }) => ({ key, name, tier, guide })),
    bookedDefinition: rubric.bookedDefinition,
    goodCallText: goodCallSection(rubric.goodCall),
  };
}
const json = JSON.stringify({ note: "Generated from setmo/src/lib/packs by realcalls/scripts/export-rubrics.ts. Don't edit by hand: change the pack in SetMo, then run pnpm rubrics:export.", services }, null, 2) + "\n";
const target = new URL("../src/grade/rubrics.json", import.meta.url);

if (process.argv.includes("--check")) {
  let current = "";
  try { current = readFileSync(target, "utf8"); } catch { /* missing */ }
  if (current !== json) {
    console.error("realcalls/src/grade/rubrics.json is out of date with SetMo's packs: run pnpm rubrics:export");
    process.exit(1);
  }
  console.log("rubrics.json matches SetMo's packs");
} else {
  writeFileSync(target, json);
  console.log(`wrote rubrics.json (${SERVICES.length} call types)`);
}
