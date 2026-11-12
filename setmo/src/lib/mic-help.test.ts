// Run: pnpm test  (Node's own test runner, through tsx)
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectMicBrowser, MIC_HELP, type MicBrowser } from "./mic-help";

// Real user agents. "prod" ones were sent to setmo.growdental.ai on 2026-11-11
// (the first is a tester's iPhone). The others are the
// exact formats those browsers send; no Edge or iPhone Safari visited that day.
const CASES: { name: string; ua: string; touch?: number; want: MicBrowser }[] = [
  // The six browsers the help is written for
  { name: "desktop Chrome, Windows (prod)", want: "chrome", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36" },
  { name: "desktop Chrome, Mac (prod)", want: "chrome", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36" },
  { name: "desktop Chrome, Linux (prod)", want: "chrome", ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36" },
  { name: "Edge, Windows", want: "edge", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.3485.66" },
  { name: "Edge, Mac", want: "edge", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.3485.66" },
  { name: "Firefox, Windows (prod)", want: "firefox", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:148.0) Gecko/20100101 Firefox/148.0" },
  { name: "Firefox, Ubuntu (prod)", want: "firefox", ua: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:134.0) Gecko/20100101 Firefox/134.0" },
  { name: "Firefox, Mac", want: "firefox", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:148.0) Gecko/20100101 Firefox/148.0" },
  { name: "Safari, Mac (prod)", want: "safari-mac", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15" },
  { name: "Safari, iPhone", want: "safari-ios", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1" },
  { name: "Safari, iPad asking for the desktop site", want: "safari-ios", touch: 5, ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15" },
  { name: "Chrome, Android (prod)", want: "chrome-android", ua: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36" },
  // Chrome on iPhone says "Safari" too: it must not get Safari's steps
  { name: "Chrome, iPhone, iOS 26.5 (prod)", want: "chrome-ios", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/157.0.8103.37 Mobile/15E148 Safari/604.1" },
  { name: "Chrome, iPhone (prod)", want: "chrome-ios", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_6_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/155.0.8059.37 Mobile/15E148 Safari/604.1" },
  // Everything else gets general steps, never another browser's
  { name: "Edge, iPhone", want: "other-ios", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/141.0.3537.71 Mobile/15E148 Safari/605.1.15" },
  { name: "Firefox, iPhone", want: "other-ios", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/145.0 Mobile/15E148 Safari/605.1.15" },
  { name: "Google app, iPhone", want: "other-ios", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/391.0.802352713 Mobile/15E148 Safari/604.1" },
  { name: "Samsung Internet", want: "other-android", ua: "Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36" },
  { name: "Edge, Android", want: "other-android", ua: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36 EdgA/156.0.3485.66" },
  { name: "Android in-app web view", want: "other-android", ua: "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/156.0.0.0 Mobile Safari/537.36" },
  { name: "Opera, Windows", want: "other", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 OPR/121.0.0.0" },
  { name: "no user agent", want: "other", ua: "" },
];

for (const c of CASES) {
  test(c.name, () => {
    assert.equal(detectMicBrowser(c.ua, c.touch ?? 0), c.want);
  });
}

test("a Mac without a touch screen keeps Safari for Mac", () => {
  assert.equal(detectMicBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", 0), "safari-mac");
});

test("only Safari's own steps mention Safari", () => {
  for (const [browser, help] of Object.entries(MIC_HELP)) {
    const text = [help.label, ...help.steps, help.fallback ?? ""].join(" ");
    assert.equal(/Safari/.test(text), browser.startsWith("safari"), `${browser}: ${text}`);
  }
});

test("every browser's steps end at Try again, with no em dashes", () => {
  for (const [browser, help] of Object.entries(MIC_HELP)) {
    assert.match(help.steps.at(-1) ?? "", /Try again/, browser);
    assert.doesNotMatch([help.label, ...help.steps, help.fallback ?? ""].join(" "), /—/, browser);
  }
});
