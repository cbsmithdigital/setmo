// Masking tests, on made-up calls only (no real patient data ever goes in tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import { maskCall, maskLeftovers, scrubText, unmaskTurns, unmaskText, anonymizeText } from "./index";
import type { PiiDetector, Turn } from "./index";

const t = (speaker: string, text: string): Turn => ({ speaker, text });
const joined = (turns: Turn[]) => turns.map((x) => x.text).join("\n");

/** A stand-in for Comprehend: flags the given phrases with a type. */
function fakeDetector(flags: { text: string; type: string; score?: number }[]): PiiDetector {
  return {
    async detect(text) {
      const out = [];
      for (const f of flags) {
        let i = text.indexOf(f.text);
        while (i >= 0) {
          out.push({ type: f.type, start: i, end: i + f.text.length, score: f.score ?? 0.99 });
          i = text.indexOf(f.text, i + 1);
        }
      }
      return out;
    },
  };
}

const CALL: Turn[] = [
  t("staff", "Thank you for calling Bright Smiles Dental, this is Sam, how can I help you?"),
  t("caller", "Hi Sam, my name is Maria Gonzalez. I saw your ad for implants."),
  t("staff", "Great, Maria! Can I get your date of birth?"),
  t("caller", "Sure, it's March 3rd, 1985."),
  t("staff", "And the best number to reach you?"),
  t("caller", "It's (480) 555-0142. Or my husband Carlos at 480-555-0199."),
  t("staff", "Perfect. And your email?"),
  t("caller", "maria.g85@gmail.com"),
  t("staff", "What's your address?"),
  t("caller", "4521 East Camelback Road, Apt 12, Phoenix, AZ 85018."),
  t("staff", "Do you have insurance?"),
  t("caller", "Yes, Delta Dental, member ID W123456789."),
  t("staff", "Dr. Patel can see you Tuesday at 3 pm. The consult is free and implants start around $3,500, or $199 a month."),
  t("caller", "Okay. That's M-A-R-I-A, by the way."),
  t("staff", "Got it, Ms. Gonzalez. We'll see you on the 15th."),
];
const OPTS = {
  caller: { name: "Maria Gonzalez", phone: "+1 480-555-0142" },
  keep: { staff: ["Sam Ortiz"], practice: ["Bright Smiles Dental of Phoenix"], doctors: ["Dr. Anita Patel"] },
  detector: fakeDetector([
    { text: "Carlos", type: "NAME" },
    { text: "Phoenix", type: "ADDRESS" },
    { text: "Patel", type: "NAME" },
    { text: "Tuesday at 3 pm", type: "DATE_TIME" },
    { text: "Sam", type: "NAME" },
  ]),
};

test("a typical new-patient call: every personal detail masked, the practice and grading context kept", async () => {
  const r = await maskCall(CALL, OPTS);
  const m = joined(r.turns);
  for (const leaked of ["Maria", "Gonzalez", "480", "555-0142", "0199", "Carlos", "maria.g85", "gmail", "4521", "Camelback", "85018", "Phoenix", "W123456789", "March 3rd", "1985", "15th"]) {
    assert.ok(!m.includes(leaked), `leaked: ${leaked}\n${m}`);
  }
  // kept: the practice, its people, its doctor, the weekday and time, prices, the insurer
  for (const kept of ["Bright Smiles Dental", "this is Sam", "Hi Sam", "Dr. Patel", "Tuesday at 3 pm", "$3,500", "$199 a month", "Delta Dental", "implants"]) {
    assert.ok(m.includes(kept), `over-masked: ${kept}\n${m}`);
  }
  assert.match(r.turns[1].text, /my name is \[CALLER\]\./);
  assert.match(r.turns[2].text, /Great, \[CALLER\]!/);
  assert.match(r.turns[3].text, /it's \[DATE_1\]\./);
  assert.match(r.turns[5].text, /It's \[PHONE_1\]\. Or my husband \[PERSON_1\] at \[PHONE_2\]\./);
  assert.match(r.turns[7].text, /^\[EMAIL_1\]$/);
  assert.match(r.turns[11].text, /member ID \[ID_1\]\./);
  assert.match(r.turns[13].text, /That's \[CALLER\], by the way/);
  assert.match(r.turns[14].text, /Ms\. \[CALLER\]\. We'll see you \[DATE_2\]\./);
  assert.equal(r.key.labels["[CALLER]"].value, "Maria");
  assert.equal(r.counts.CALLER, 4); // full name, first name, spelled out, "Ms. Gonzalez"
  assert.equal(r.counts.ADDRESS, 3); // street + unit, city, state + ZIP
});

test("unmasking gives back exactly what was said, and labels in notes read naturally", async () => {
  const r = await maskCall(CALL, OPTS);
  assert.deepEqual(unmaskTurns(r.turns, r.key).map((x) => x.text), CALL.map((x) => x.text));
  assert.equal(unmaskText("Used [CALLER]'s name twice; confirmed [PHONE_1].", r.key), "Used Maria's name twice; confirmed (480) 555-0142.");
  assert.equal(anonymizeText("Used [CALLER]'s name; confirmed [PHONE_1]."), "Used the caller's name; confirmed a phone number.");
});

test("a number said in words, and said again in digits, gets one label", async () => {
  const r = await maskCall(
    [
      t("caller", "My number is four eight oh, five five five, oh one four two."),
      t("staff", "So that's 480-555-0142, and a backup?"),
      t("caller", "Double five five, one two one two."),
    ],
    {}
  );
  assert.match(r.turns[0].text, /My number is \[PHONE_1\]\./);
  assert.match(r.turns[1].text, /that's \[PHONE_1\], and a backup/);
  assert.match(r.turns[2].text, /^\[PHONE_2\]\.$/);
});

test("Spanish call, accents or not", async () => {
  const r = await maskCall(
    [
      t("caller", "Hola, me llamo José Pérez, nací el 12 de marzo de 1990."),
      t("caller", "Mi teléfono es 602 555 0111 y vivo en Calle Juárez 220."),
      t("staff", "Gracias, Jose. Lo vemos el martes a las 10."),
    ],
    { caller: { name: "Jose Perez" }, language: "es" }
  );
  const m = joined(r.turns);
  for (const leaked of ["José", "Pérez", "Jose", "marzo", "1990", "602", "Juárez", "220"]) assert.ok(!m.includes(leaked), `leaked: ${leaked}\n${m}`);
  assert.ok(m.includes("el martes a las 10"), m);
  assert.match(r.turns[0].text, /me llamo \[CALLER\], nací \[DATE_1\]\./);
});

test("a caller whose name is an everyday word: only the capitalized name is masked", async () => {
  const r = await maskCall(
    [t("staff", "The price will be $3,500 for one implant."), t("caller", "Okay, this is Will Price, I'll think about it.")],
    { caller: { name: "Will Price" } }
  );
  assert.equal(r.turns[0].text, "The price will be $3,500 for one implant.");
  assert.equal(r.turns[1].text, "Okay, this is [CALLER], I'll think about it.");
});

test("an all-lowercase transcript still masks the caller and names after 'my name is'", async () => {
  const withDetails = await maskCall([t("caller", "hi my name is maria and i need implants")], { caller: { firstName: "Maria" } });
  assert.equal(withDetails.turns[0].text, "hi my name is [CALLER] and i need implants");
  const noDetails = await maskCall([t("caller", "hi my name is linda and i need implants")], {});
  assert.equal(noDetails.turns[0].text, "hi my name is [PERSON_1] and i need implants");
});

test("cards, Social Security numbers and IDs; times, counts and prices stay", async () => {
  const r = await maskCall(
    [
      t("caller", "My card is 4111 1111 1111 1111 and my social is 123-45-6789."),
      t("caller", "Policy number X J H 4 4 5 2 2 9 0, group 7781234."),
      t("staff", "Great. It takes 3 to 4 weeks, 2 implants, about 4,500 dollars, at 3:30 or 10 am."),
    ],
    {}
  );
  assert.match(r.turns[0].text, /My card is \[CARD_1\] and my social is \[ID_1\]\./);
  assert.ok(!r.turns[1].text.match(/4 4 5|7781234/), r.turns[1].text);
  assert.equal(r.turns[2].text, "Great. It takes 3 to 4 weeks, 2 implants, about 4,500 dollars, at 3:30 or 10 am.");
});

test("spoken email after a cue, and a date of birth said as numbers", async () => {
  const r = await maskCall(
    [
      t("caller", "My email is maria gonzalez eighty five at gmail dot com."),
      t("caller", "Date of birth is oh three, twelve, eighty five."),
    ],
    {}
  );
  assert.equal(r.turns[0].text, "My email is [EMAIL_1].");
  assert.equal(r.turns[1].text, "Date of birth is [DATE_1].");
});

test("the detector's dates that are only a weekday or time are left alone; its names inside the practice's are dropped", async () => {
  const r = await maskCall(
    [t("staff", "Dr. Patel has Thursday morning or next Monday at 2."), t("caller", "Thursday works, my sister Ana will drive me.")],
    {
      keep: { doctors: ["Anita Patel"] },
      detector: fakeDetector([
        { text: "Dr. Patel", type: "NAME" },
        { text: "Thursday morning", type: "DATE_TIME" },
        { text: "next Monday at 2", type: "DATE_TIME" },
        { text: "Ana", type: "NAME" },
        { text: "Thursday", type: "DATE_TIME" },
      ]),
    }
  );
  assert.equal(r.turns[0].text, "Dr. Patel has Thursday morning or next Monday at 2.");
  assert.equal(r.turns[1].text, "Thursday works, my sister [PERSON_1] will drive me.");
});

test("a detected date keeps its weekday readable, and the day of the month stays masked", async () => {
  const r = await maskCall(
    [t("staff", "We have Friday the 13th at 9 am, or Monday afternoon."), t("caller", "My birthday is Tuesday, March 3rd 1970.")],
    { detector: fakeDetector([{ text: "Friday the 13th", type: "DATE_TIME" }, { text: "Tuesday, March 3rd 1970", type: "DATE_TIME" }]) }
  );
  assert.equal(r.turns[0].text, "We have Friday [DATE_1] at 9 am, or Monday afternoon.");
  assert.equal(r.turns[1].text, "My birthday is Tuesday, [DATE_2].");
});

test("low-confidence detector hits are ignored", async () => {
  const r = await maskCall([t("caller", "I want Crowns and a Bridge.")], { detector: fakeDetector([{ text: "Bridge", type: "NAME", score: 0.3 }]) });
  assert.equal(r.turns[0].text, "I want Crowns and a Bridge.");
});

test("if the detector fails, masking fails (the call waits; it's never graded unmasked)", async () => {
  const broken: PiiDetector = { async detect() { throw new Error("Comprehend unavailable"); } };
  await assert.rejects(maskCall([t("caller", "my name is Maria")], { detector: broken }), /Comprehend unavailable/);
});

test("text that already looks like a label can't confuse unmasking", async () => {
  const r = await maskCall([t("caller", "The form said [PHONE_1] and [inaudible], my name is Maria.")], { caller: { name: "Maria Lopez" } });
  assert.equal(r.turns[0].text, "The form said (PHONE_1) and [inaudible], my name is [CALLER].");
  assert.equal(unmaskTurns(r.turns, r.key)[0].text, "The form said (PHONE_1) and [inaudible], my name is Maria.");
});

test("details the grader says it still sees are masked in place, keeping every label", async () => {
  const first = await maskCall(
    [t("caller", "It's Maria, my husband Carlos called before."), t("caller", "Carlos can reach me at 480-555-0142.")],
    { caller: { name: "Maria Lopez" } }
  );
  assert.match(first.turns[0].text, /Carlos/); // no detector in this test, so it slipped through
  const { result, added } = maskLeftovers(first, [{ text: "Carlos", kind: "PERSON" }]);
  assert.equal(added, 2);
  assert.equal(result.turns[0].text, "It's [CALLER], my husband [PERSON_1] called before.");
  assert.equal(result.turns[1].text, "[PERSON_1] can reach me at [PHONE_1].");
  assert.deepEqual(unmaskTurns(result.turns, result.key).map((x) => x.text), ["It's Maria, my husband Carlos called before.", "Carlos can reach me at 480-555-0142."]);
  assert.equal(scrubText("Carlos wants a callback at 480-555-0142.", result), "[PERSON_1] wants a callback at [PHONE_1].");
});

test("an empty or wordless call is fine", async () => {
  const r = await maskCall([t("caller", ""), t("staff", "...")], {});
  assert.deepEqual(r.turns.map((x) => x.text), ["", "..."]);
  assert.deepEqual(r.key.originals, [[], []]);
});
