// Speaker handling: transcription labels → staff / caller; splitting a flat transcript.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { z } from "zod";
import { assignRoles, splitSpeakers } from "./speakers";
import { maskCall } from "../mask/engine";
import { unmaskTurns } from "../mask/unmask";
import type { ModelClient, StructuredRequest } from "./model";

test("transcription labels become staff and caller: by cue first, then by direction", () => {
  const cued = assignRoles(
    [
      { speaker: "spk_0", text: "Hello?" },
      { speaker: "spk_1", text: "Hi, this is Sam with Bright Smiles Dental, returning your call." },
      { speaker: "spk_0", text: "Oh yes." },
    ],
    { direction: "unknown", practiceNames: ["Bright Smiles Dental"] },
  );
  assert.deepEqual(cued.map((t) => t.speaker), ["caller", "staff", "caller"]);
  const inbound = assignRoles([{ speaker: "A", text: "Good morning." }, { speaker: "B", text: "Hi, I have a question." }], { direction: "inbound", practiceNames: [] });
  assert.deepEqual(inbound.map((t) => t.speaker), ["staff", "caller"]);
  const outbound = assignRoles([{ speaker: "A", text: "Hello?" }, { speaker: "B", text: "Hi there." }], { direction: "outbound", practiceNames: [] });
  assert.deepEqual(outbound.map((t) => t.speaker), ["caller", "staff"]);
  const already = [{ speaker: "staff", text: "Hi" }, { speaker: "caller", text: "Hey" }];
  assert.equal(assignRoles(already, { direction: "inbound", practiceNames: [] }), already);
});

const fakeModel = (reply: (req: StructuredRequest<z.ZodType>) => unknown): ModelClient => ({
  async structured(req) {
    return { data: req.schema.parse(reply(req as StructuredRequest<z.ZodType>)), usage: { model: req.model, inputTokens: 500, outputTokens: 400 } };
  },
});

test("a flat transcript is split on the masked text, and the key still restores every turn exactly", async () => {
  const flat = "thanks for calling bright smiles this is sam. hi my name is maria and my number is 480-555-0142. great maria, we can see you tuesday.";
  const masked = await maskCall([{ speaker: "unknown", text: flat }], { caller: { firstName: "Maria" }, keep: { staff: ["Sam Ortiz"], practice: ["Bright Smiles"] } });
  const m = masked.turns[0].text;
  assert.ok(!m.includes("maria") && !m.includes("0142"));
  let seenUser = "";
  const model = fakeModel((req) => {
    seenUser = req.user;
    const [a, b, c] = m.split(/(?<=sam\.) |(?<=\[PHONE_1\]\.) /);
    return { turns: [{ speaker: "staff", text: a }, { speaker: "caller", text: b }, { speaker: "staff", text: c }] };
  });
  const out = await splitSpeakers(model, masked, { direction: "inbound" });
  assert.equal(out.split, true);
  assert.ok(!seenUser.includes("maria") && !seenUser.includes("0142")); // the splitter saw only masked text
  assert.deepEqual(out.result.turns.map((t) => t.speaker), ["staff", "caller", "staff"]);
  assert.equal(unmaskTurns(out.result.turns, out.result.key).map((t) => t.text).join(" "), flat);
});

test("a split that changes the words is thrown away (graded as one block instead)", async () => {
  const masked = await maskCall([{ speaker: "unknown", text: "hi this is sam. my name is maria." }], { caller: { firstName: "Maria" } });
  const model = fakeModel(() => ({ turns: [{ speaker: "staff", text: "Hi, this is Sam." }, { speaker: "caller", text: "My name is [CALLER]." }] }));
  const out = await splitSpeakers(model, masked, { direction: "inbound" });
  assert.equal(out.split, false);
  assert.equal(out.result, masked);
});
