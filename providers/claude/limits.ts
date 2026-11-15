// Telling Claude's usage-window limit from a short rate limit (T7). Both come as status 429. The window
// limit is the one where trying again only burns calls until the window opens again:
// - the reply's `anthropic-ratelimit-unified-status` header says "rejected" (subscription windows), or
// - Claude asks to wait more than two minutes (`retry-after` over 120 s).
// The words of the body are not used: Claude's ordinary per-minute replies say "rate limit" too, and
// those should be waited out and tried again (T6).

import type { UsageLimit } from "../types.ts";

/** Waits Claude asks for above this many seconds mean the window limit, not a short rate limit. */
export const longWaitSeconds = 120;

/** A reset header (seconds since 1970) as ms, or undefined when missing or not a time. */
function resetHeader(headers: Headers, name: string): number | undefined {
  const value = Number(headers.get(name));
  return Number.isFinite(value) && value > 1_000_000_000 ? value * 1000 : undefined;
}

/**
 * When the window opens again: the overall reset header, else the reset of the window that says "rejected"
 * (5 hours, then 7 days), else the 5-hour reset, else now plus retry-after. Undefined when Claude says nothing.
 */
function resetAt(headers: Headers, retryAfter: number, now: number): number | undefined {
  const prefix = "anthropic-ratelimit-unified";
  const overall = resetHeader(headers, `${prefix}-reset`);
  if (overall !== undefined) return overall;
  for (const window of ["5h", "7d"]) {
    if (headers.get(`${prefix}-${window}-status`) === "rejected") {
      const at = resetHeader(headers, `${prefix}-${window}-reset`);
      if (at !== undefined) return at;
    }
  }
  return resetHeader(headers, `${prefix}-5h-reset`) ?? (retryAfter > 0 ? now + retryAfter * 1000 : undefined);
}

/** The usage-window limit a refused reply means, or undefined when it is something else. */
export function usageLimitOf(status: number, headers: Headers, now = Date.now()): UsageLimit | undefined {
  if (status !== 429) return undefined;
  const retryAfter = Number(headers.get("retry-after"));
  const wait = Number.isFinite(retryAfter) ? retryAfter : 0;
  const rejected = headers.get("anthropic-ratelimit-unified-status") === "rejected";
  if (!rejected && wait <= longWaitSeconds) return undefined;
  const at = resetAt(headers, wait, now);
  return at === undefined ? {} : { resetAt: at };
}
