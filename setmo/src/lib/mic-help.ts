// "How to turn on your mic": which browser the trainee is in, and the steps that
// match what's on their screen. A page can't open the browser's settings for the
// user, so the best it can do is name the right buttons.
//
// Read from the user agent, most specific first. Chrome on iPhone (CriOS) and
// Edge (Edg) also say "Safari", and Edge also says "Chrome", so they're checked
// before Safari and Chrome. An iPad asking for the desktop site says "Macintosh";
// only its touch screen gives it away.

export type MicBrowser =
  | "chrome"
  | "edge"
  | "firefox"
  | "safari-mac"
  | "safari-ios"
  | "chrome-ios"
  | "chrome-android"
  | "other-ios"
  | "other-android"
  | "other";

export function detectMicBrowser(ua: string, maxTouchPoints = 0): MicBrowser {
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1);
  if (ios) {
    if (/CriOS\//.test(ua)) return "chrome-ios";
    // Other iPhone browsers and in-app browsers, some of which also look like Safari.
    if (/EdgiOS\/|FxiOS\/|OPiOS\/|OPT\/|GSA\/|DuckDuckGo\/|FBAN|FBAV|Instagram|Line\//.test(ua)) return "other-ios";
    return /Version\/[\d.]+.*Safari\//.test(ua) ? "safari-ios" : "other-ios";
  }
  if (/Android/.test(ua)) {
    // Edge, Samsung Internet, Firefox, Opera and in-app web views all say "Chrome" or
    // lay their settings out differently.
    if (/EdgA\/|SamsungBrowser\/|Firefox\/|OPR\/|Opera|UCBrowser\/|YaBrowser\/|; wv\)/.test(ua)) return "other-android";
    return /Chrome\/[\d.]+/.test(ua) ? "chrome-android" : "other-android";
  }
  if (/Edge?\//.test(ua)) return "edge";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/OPR\/|Opera/.test(ua)) return "other";
  if (/Chrome\/|Chromium\//.test(ua)) return "chrome";
  if (/Macintosh/.test(ua) && /Version\/[\d.]+.*Safari\//.test(ua)) return "safari-mac";
  return "other";
}

export type MicHelp = {
  /** Shown as "Steps for …". */
  label: string;
  steps: string[];
  /** A second route, when the first one isn't there. */
  fallback?: string;
};

// **text** is shown in bold. Inside a partner's app the address bar shows the
// partner's site, which is the site the browser asks about, so the steps say
// "the web address" and "this website" rather than naming SetMo.
export const MIC_HELP: Record<MicBrowser, MicHelp> = {
  chrome: {
    label: "Chrome",
    steps: [
      "Click the icon left of the web address (a lock or two sliders).",
      "Turn **Microphone** on, or set it to **Allow**.",
      "Click **Try again** below.",
    ],
  },
  edge: {
    label: "Microsoft Edge",
    steps: ["Click the lock icon left of the web address.", "Set **Microphone** to **Allow**.", "Click **Try again** below."],
  },
  firefox: {
    label: "Firefox",
    steps: [
      "Click the crossed-out microphone icon left of the web address.",
      "Next to **Use the Microphone**, click the **X** to clear the block.",
      "Click **Try again** below, then choose **Allow**.",
    ],
  },
  "safari-mac": {
    label: "Safari on Mac",
    steps: [
      "In the menu bar, choose **Safari → Settings**, then click **Websites**.",
      "Click **Microphone**, then set this website to **Allow**.",
      "Click **Try again** below.",
    ],
  },
  "safari-ios": {
    label: "Safari on iPhone and iPad",
    steps: [
      "Tap **aA** (or the page menu) in the address bar.",
      "Tap **Website Settings**, then set **Microphone** to **Allow**.",
      "Tap **Try again** below.",
    ],
    fallback: "Still blocked? In the Settings app, go to **Apps → Safari → Microphone** and choose **Ask**.",
  },
  "chrome-ios": {
    label: "Chrome on iPhone and iPad",
    steps: [
      "Tap the microphone icon on the left of the address bar.",
      "Turn the microphone permission on.",
      "Tap **Try again** below.",
    ],
    fallback: "No microphone icon? In the Settings app, go to **Apps → Chrome** and turn on **Microphone**.",
  },
  "chrome-android": {
    label: "Chrome on Android",
    steps: [
      "Tap the icon left of the web address, then tap **Permissions**.",
      "Turn on **Microphone**.",
      "Tap **Try again** below.",
    ],
    fallback: "Not listed? Tap **⋮ → Settings → Site settings → Microphone**, then allow this website.",
  },
  "other-ios": {
    label: "iPhone and iPad",
    steps: [
      "Open the **Settings** app and go to **Apps**, then your browser.",
      "Turn on **Microphone**.",
      "Come back here and tap **Try again**.",
    ],
  },
  "other-android": {
    label: "Android",
    steps: [
      "Tap the icon left of the web address, or open your browser's site settings.",
      "Allow the **Microphone** for this website.",
      "Tap **Try again** below.",
    ],
  },
  other: {
    label: "your browser",
    steps: ["Click the icon left of the web address.", "Set **Microphone** to **Allow** for this website.", "Click **Try again** below."],
  },
};
