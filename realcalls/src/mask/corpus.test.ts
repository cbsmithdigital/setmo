// Role-play calls with planted fake details: everything personal must be
// masked, everything grading needs must stay, and the key must restore each
// call exactly. All names, numbers and addresses here are made up. The
// stand-in detector flags only free-floating names and cities, the part Amazon
// Comprehend covers in the box; everything else is the rules' job.
import { test } from "node:test";
import assert from "node:assert/strict";
import { maskCall } from "./engine";
import { unmaskTurns } from "./unmask";
import type { CallerDetails, KeepList, PiiDetector, Turn } from "./types";

const detectorFor = (names: string[]): PiiDetector => ({
  async detect(text) {
    return names.flatMap((n) => [...text.matchAll(new RegExp(`\\b${n}\\b`, "g"))].map((m) => ({ type: /^[A-Z][a-z]+$/.test(n) && CITIES.includes(n) ? "ADDRESS" : "NAME", start: m.index!, end: m.index! + n.length, score: 0.97 })));
  },
});
const CITIES = ["Tempe", "Mesa", "Chandler"];

type Case = { name: string; turns: [string, string][]; caller?: CallerDetails; keep?: KeepList; detected?: string[]; language?: "en" | "es"; mustMask: string[]; mustKeep: string[] };

const CASES: Case[] = [
  {
    name: "implant, incoming, the full set",
    caller: { name: "Joanna Reyes", phone: "602-555-0187" },
    keep: { staff: ["Tara Quinn"], practice: ["Desert Bloom Dental"], doctors: ["Dr. Felix Okafor"] },
    detected: ["Ray", "Tempe"],
    turns: [
      ["staff", "Thank you for calling Desert Bloom Dental, this is Tara."],
      ["caller", "Hi Tara, this is Joanna Reyes. My husband Ray saw your implant ad."],
      ["staff", "Wonderful, Joanna. What's your date of birth?"],
      ["caller", "June 14th, 1962. My cell is (602) 555-0187 and email is j dot reyes at yahoo dot com."],
      ["staff", "And your address?"],
      ["caller", "1840 North Scottsdale Road, Suite 210, in Tempe. Insurance is Cigna, member number U4471 9920 3."],
      ["staff", "Dr. Okafor can see you next Wednesday at 2:15. Implants start at $3,999 per arch with a $250 deposit."],
    ],
    mustMask: ["Joanna", "Reyes", "Ray", "June 14th", "1962", "602", "0187", "yahoo", "1840", "Scottsdale", "Suite 210", "Tempe", "U4471", "9920"],
    mustKeep: ["Desert Bloom Dental", "this is Tara", "Hi Tara", "Dr. Okafor", "next Wednesday at 2:15", "$3,999 per arch", "$250 deposit", "Cigna", "Implants"],
  },
  {
    name: "denture callback, number in words, a daughter's name, birth month and year",
    caller: { name: "Robert Kline" },
    keep: { staff: ["Luis Garza"], practice: ["Mesa Smile Studio"] },
    detected: ["Jennifer"],
    turns: [
      ["caller", "Hello?"],
      ["staff", "Hi, is this Robert? This is Luis with Mesa Smile Studio, returning your call about dentures."],
      ["caller", "Yes. My daughter Jennifer handles my appointments. Her number is four eight oh, two two two, nine one nine one."],
      ["staff", "Got it. And you were born?"],
      ["caller", "Born March of 58. Mornings are best, maybe Thursday."],
    ],
    mustMask: ["Robert", "Jennifer", "four eight oh", "nine one nine one", "March of 58"],
    mustKeep: ["This is Luis with Mesa Smile Studio", "dentures", "Mornings are best, maybe Thursday"],
  },
  {
    name: "Spanish call: email, address, birthday, phone in words",
    caller: { name: "Guadalupe Torres" },
    keep: { staff: ["Rosa Medina"], practice: ["Clínica Dental Sol"] },
    language: "es",
    turns: [
      ["staff", "Clínica Dental Sol, habla Rosa."],
      ["caller", "Hola, me llamo Guadalupe Torres. Mi correo es lupita punto torres arroba gmail punto com."],
      ["caller", "Vivo en Calle Roosevelt 3021 y mi cumpleaños es el 9 de agosto de 1975."],
      ["caller", "Mi teléfono es seis cero dos, cinco cinco cinco, cero uno tres tres."],
      ["staff", "Perfecto, la cita es el martes a las 10 de la mañana."],
    ],
    mustMask: ["Guadalupe", "Torres", "lupita", "gmail", "Roosevelt", "3021", "agosto", "1975", "seis cero dos", "cero uno tres tres"],
    mustKeep: ["Clínica Dental Sol, habla Rosa", "el martes a las 10 de la mañana"],
  },
  {
    name: "ortho for a child: the child's name and date of birth, a policy number, address and ZIP",
    caller: { name: "Danielle Brooks" },
    keep: { staff: ["Kim Ito"], practice: ["Chandler Kids Ortho"] },
    detected: ["Ethan"],
    turns: [
      ["staff", "Chandler Kids Ortho, this is Kim."],
      ["caller", "Hi, I'm Danielle Brooks, my son Ethan is 12 and needs braces."],
      ["caller", "His date of birth is 4/19/2013 and the policy number is BCX-889-221-0."],
      ["caller", "We live at 77 Maple Ct, zip code 85284."],
      ["staff", "Great, our free consult takes about 45 minutes."],
    ],
    mustMask: ["Danielle", "Brooks", "Ethan", "4/19/2013", "BCX-889-221-0", "77 Maple Ct", "85284"],
    mustKeep: ["this is Kim", "is 12 and needs braces", "free consult takes about 45 minutes"],
  },
  {
    name: "cosmetic: last four of a Social Security number and a card",
    caller: { name: "Priya Natarajan" },
    turns: [
      ["caller", "This is Priya. The last four of my social is 9087 if you need it."],
      ["caller", "For the deposit, my card is 5500 0000 0000 0004."],
      ["staff", "Thanks. Whitening is $450 and veneers are about $1,200 a tooth."],
    ],
    mustMask: ["Priya", "9087", "5500 0000 0000 0004"],
    mustKeep: ["Whitening is $450", "$1,200 a tooth"],
  },
  {
    name: "wisdom teeth: a written email, a number with dots, Friday the 13th",
    caller: { name: "Kevin O'Neil" },
    turns: [
      ["caller", "You can email k.oneil+dental@outlook.com or call me back at 480.555.0110."],
      ["staff", "We have Friday the 13th at 9 am, or Monday afternoon."],
    ],
    mustMask: ["k.oneil", "outlook", "480.555.0110", "the 13th"],
    mustKeep: ["Friday", "at 9 am, or Monday afternoon"],
  },
  {
    name: "a missing 'is' and a husband named later",
    caller: { name: "Vanessa Ruiz" },
    turns: [
      ["caller", "Hi, my names Vanessa Ruiz, I'm calling for my husband, his name is Marco."],
      ["staff", "Of course. Is Marco a new patient?"],
    ],
    detected: ["Marco"],
    mustMask: ["Vanessa", "Ruiz", "Marco"],
    mustKeep: ["calling for my husband", "a new patient"],
  },
  {
    name: "answers in the next turn: a name, an email, a member ID spelled out (no caller details)",
    keep: { staff: ["Nora Diaz"], practice: ["Valley Family Dental"] },
    turns: [
      ["staff", "Valley Family Dental, this is Nora. Can I get your name?"],
      ["caller", "Sure, it's Linda Park."],
      ["staff", "Thanks, Linda. And your email?"],
      ["caller", "It's linda p eighty two at gmail dot com."],
      ["staff", "What's your member ID?"],
      ["caller", "W, 8, 8, 4, 1, 2, 7."],
      ["staff", "Perfect, we'll see you Tuesday at 10."],
    ],
    mustMask: ["Linda Park", "linda p", "gmail", "W, 8, 8, 4, 1, 2, 7"],
    mustKeep: ["this is Nora", "Can I get your name?", "we'll see you Tuesday at 10"],
  },
  {
    name: "an all-lowercase transcript with a birthday said as words",
    caller: { name: "Tom Baker" },
    keep: { staff: ["Ann Lee"], practice: ["Sunny Dental"] },
    turns: [
      ["staff", "hi this is ann from sunny dental, can i get your name"],
      ["caller", "its tom baker"],
      ["staff", "and your birthday"],
      ["caller", "july fourth nineteen seventy"],
    ],
    mustMask: ["tom", "baker", "july fourth", "nineteen seventy"],
    mustKeep: ["this is ann from sunny dental", "and your birthday"],
  },
];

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
