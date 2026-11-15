// Temporary trouble: what a turn waits out and tries again. Providers report failures as error events
// with retryable set; this file handles the rest, a provider stream that throws (a fault, or a lost
// connection that escaped the provider), and the growing waits between tries.

import { messageOf } from "../storage/format-file.ts";

const CODES = /^(UND_ERR|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN|EPIPE)/;
const WORDS = /fetch failed|terminated|other side closed|socket hang up|ECONNRESET|timed? ?out/i;

/** For an error thrown out of a provider stream: its message, and whether it looks like a lost connection. */
export function thrownTrouble(error: unknown): { message: string; retryable: boolean } {
  const cause = error instanceof Error ? error.cause : undefined;
  const code = String(codeOf(cause) ?? codeOf(error) ?? "");
  const text = `${messageOf(error)} ${cause === undefined ? "" : messageOf(cause)}`;
  return { message: messageOf(error), retryable: CODES.test(code) || WORDS.test(text) };
}

function codeOf(value: unknown): unknown {
  return typeof value === "object" && value !== null && "code" in value ? value.code : undefined;
}

/** Waits 2, 4, 8, 16, then 30 s for every later try (attempt counts from 1). */
export function defaultRetryDelay(attempt: number): number {
  return Math.min(30, 2 ** attempt) * 1000;
}

/** The words the screen shows while the turn waits. */
export function waitingText(reason: string, inMs: number): string {
  return `Waiting: ${reason}, trying again in ${Math.round(inMs / 1000)} s`;
}
