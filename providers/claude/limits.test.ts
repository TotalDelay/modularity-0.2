import { test } from "node:test";
import assert from "node:assert/strict";
import { usageLimitOf } from "./limits.ts";
import { createClaudeProvider } from "./claude.ts";
import { collect, plainRequest, testFetch, testSignIn } from "./testing.ts";

const now = 1_800_000_000_000;

test("a 429 with the rejected status is the usage limit, reset from the headers", () => {
  const headers = new Headers({ "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": "1800003600" });
  assert.deepEqual(usageLimitOf(429, headers, now), { resetAt: 1_800_003_600_000 });
  const windows = new Headers({
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-5h-status": "allowed", "anthropic-ratelimit-unified-5h-reset": "1800001000",
    "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-7d-reset": "1800500000",
  });
  assert.deepEqual(usageLimitOf(429, windows, now), { resetAt: 1_800_500_000_000 });
  assert.deepEqual(usageLimitOf(429, new Headers({ "anthropic-ratelimit-unified-status": "rejected" }), now), {});
});

test("a long retry-after is the usage limit; a short one, another status or no sign is not", () => {
  assert.deepEqual(usageLimitOf(429, new Headers({ "retry-after": "600" }), now), { resetAt: now + 600_000 });
  assert.equal(usageLimitOf(429, new Headers({ "retry-after": "20" }), now), undefined);
  assert.equal(usageLimitOf(429, new Headers(), now), undefined);
  assert.equal(usageLimitOf(529, new Headers({ "retry-after": "600" }), now), undefined);
  assert.equal(usageLimitOf(429, new Headers({ "anthropic-ratelimit-unified-status": "allowed" }), now), undefined);
});

test("the provider reports the usage limit as an error that is not retried, with the reset time", async () => {
  const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Usage limit reached" } });
  const { fetch } = testFetch([
    { status: 429, body, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": "1800003600" } },
    { status: 429, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Slow down" } }), headers: { "retry-after": "5" } },
  ]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  const never = new AbortController().signal;
  assert.deepEqual(await collect(claude.send(plainRequest(), never)), [{
    type: "error", message: "Claude's usage limit is reached: Usage limit reached", retryable: false,
    usageLimit: { resetAt: 1_800_003_600_000 },
  }]);
  assert.deepEqual(await collect(claude.send(plainRequest(), never)), [
    { type: "error", message: "Claude 429: Slow down (Claude asks to wait 5 s)", retryable: true },
  ]);
});
