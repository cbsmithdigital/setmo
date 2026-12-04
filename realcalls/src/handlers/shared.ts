// Shared by the Lambda entry points.

/** Every API response: JSON, never cached (it may carry patient data). */
export function json(statusCode: number, body: unknown) {
  return { statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) };
}

/** Until a handler is built, it answers 501 (the box isn't deployed yet). */
export const notBuilt = (what: string) => json(501, { error: `${what} isn't built yet` });
