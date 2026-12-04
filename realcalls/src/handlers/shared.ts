// Shared by the Lambda entry points.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Every API response: JSON, never cached (it may carry patient data). */
export function json(statusCode: number, body: unknown) {
  return { statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) };
}

/** Browsers call the viewer straight from SetMo's site: its responses name that
 *  origin (only that one) so the browser hands them to SetMo's page. */
export function withCors<T extends { headers?: Record<string, string | number | boolean> }>(res: T, requestOrigin: string | undefined, allowed = process.env.SETMO_ORIGIN): T {
  if (!allowed || requestOrigin !== allowed) return res;
  return { ...res, headers: { ...(res.headers ?? {}), "access-control-allow-origin": allowed, vary: "Origin" } };
}

/** Until a handler is built, it answers 501 (the box isn't deployed yet). */
export const notBuilt = (what: string) => json(501, { error: `${what} isn't built yet` });

/** One JSON log line. Fields must be ids, statuses, counts or error classes:
 *  never call words or personal values. */
export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, string | number | boolean | null> = {}) {
  console.log(JSON.stringify({ level, msg, ...fields }));
}

/** An error's class, safe to log. Messages are left out: an unknown error's
 *  message could quote data. */
export function errorName(e: unknown): string {
  return (e as { name?: string })?.name ?? "Error";
}

export const sha256hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** HMAC-SHA256 over "<timestamp>.<METHOD>.<path>.<body>", hex. SetMo signs sync
 *  requests this way and the box signs numbers to SetMo the same way. */
export function signRequest(secret: string, ts: string, method: string, path: string, body: string): string {
  return createHmac("sha256", secret).update(`${ts}.${method.toUpperCase()}.${path}.${body}`).digest("hex");
}

export function verifySignature(secret: string, headers: Record<string, string | undefined>, method: string, path: string, body: string, now = Date.now()): boolean {
  const ts = header(headers, "x-setmo-timestamp");
  const sig = header(headers, "x-setmo-signature");
  if (!ts || !sig || !/^\d{10}$/.test(ts)) return false;
  if (Math.abs(now / 1000 - Number(ts)) > 300) return false; // five minutes either way
  return safeEqual(signRequest(secret, ts, method, path, body), sig);
}

/** A header, case-insensitively (API Gateway keeps the sender's casing). */
export function header(headers: Record<string, string | undefined> | null | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const k = Object.keys(headers).find((h) => h.toLowerCase() === name);
  return k ? headers[k] : undefined;
}

export function bearer(headers: Record<string, string | undefined> | null | undefined): string | null {
  const v = header(headers, "authorization");
  const m = v?.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}
