// Signing for SetMo ↔ the real-call box (realcalls/ in this repo). Pure
// node:crypto, no SetMo imports, so the box's tests can check SetMo's
// signatures and viewer passes against its own verifiers.
import { createHash, createHmac, createPrivateKey, randomBytes, sign, timingSafeEqual } from "node:crypto";

export const sha256hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** A staff member's email as the box knows it: hashed, so the roster never holds
 *  emails. Matches CallRail's agent_email (realcalls/src/sources/callrail.ts emailId). */
export const staffEmailId = (email: string) => `email:${sha256hex(email.trim().toLowerCase())}`;

/** HMAC-SHA256 over "<timestamp>.<METHOD>.<path>.<body>", hex: the box's scheme both ways. */
export function signRequest(secret: string, ts: string, method: string, path: string, body: string): string {
  return createHmac("sha256", secret).update(`${ts}.${method.toUpperCase()}.${path}.${body}`).digest("hex");
}

/** Headers for a signed request to the box. */
export function signedHeaders(secret: string, method: string, path: string, body: string, now = Date.now()): Record<string, string> {
  const ts = String(Math.floor(now / 1000));
  return { "content-type": "application/json", "x-setmo-timestamp": ts, "x-setmo-signature": signRequest(secret, ts, method, path, body) };
}

/** Checks a request the box signed (its numbers to SetMo): signature and a timestamp within five minutes. */
export function verifySigned(secret: string, ts: string | null, sig: string | null, method: string, path: string, body: string, now = Date.now()): boolean {
  if (!ts || !sig || !/^\d{10}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const expected = Buffer.from(signRequest(secret, ts, method, path, body));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/**
 * SetMo's viewer pass for the box: an ES256 JWT (iss "setmo", aud "realcalls"),
 * ten minutes at most. `claims`: sub (user id), cust (account id), role
 * (manager | staff), offices, mfa (true: signed in with two-step).
 */
export function signViewerPass(claims: { sub: string; cust: string; role: "manager" | "staff"; offices: string[]; mfa: true }, privateKeyPem: string, now = Date.now(), ttlSeconds = 600): string {
  const iat = Math.floor(now / 1000);
  const header = b64url(JSON.stringify({ alg: "ES256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: "setmo", aud: "realcalls", iat, exp: iat + Math.min(600, ttlSeconds), jti: randomBytes(12).toString("hex"), ...claims }));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), { key: createPrivateKey(privateKeyPem), dsaEncoding: "ieee-p1363" });
  return `${header}.${payload}.${b64url(signature)}`;
}

/** An integrator API key for the box's Calls API: shown once, stored only as a hash. */
export function newApiKey(): { key: string; hash: string; lastFour: string } {
  const key = `rck_live_${randomBytes(24).toString("base64url")}`;
  return { key, hash: sha256hex(key), lastFour: key.slice(-4) };
}

/** A webhook secret (GHL): shown once inside the webhook URL, stored only as a hash. */
export function newSecret(): { secret: string; hash: string } {
  const secret = randomBytes(24).toString("base64url");
  return { secret, hash: sha256hex(secret) };
}
