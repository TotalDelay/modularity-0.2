// What a sign-in piece gives the Gemini provider. A sign-in piece (a "route") knows how to sign in,
// where to send, which models it offers and how it wraps the shared request; the provider does the
// rest. Routes live in signin-official/ and signin-personal/; nothing here imports either of them.

import type { ModelInfo, UsageLimit } from "../types.ts";
import type { GeminiRequest, GeminiResponse } from "./wire.ts";

/** The fetch function the provider and its routes use; tests replace it with recorded answers. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** One ready HTTP call: where to send it, with which headers and body. */
export type RouteCall = { url: string; headers: Record<string, string>; body: string };

/** What the provider hands a route for one request. */
export type RouteRequest = { model: string; effort: string; body: GeminiRequest; signal: AbortSignal };

/** A sign-in piece for the Gemini provider. */
export type GeminiRoute = {
  /** Short name of the route, shown in error messages ("API key", "personal sign-in"). */
  label: string;
  /** Google's own models this route can reach, with their effort levels. */
  models(): Promise<ModelInfo[]>;
  /** Signs in if needed, sets how much the model thinks, and makes the streaming call. */
  prepare(request: RouteRequest): Promise<RouteCall>;
  /** Takes one streamed frame of this route and gives the shared answer chunk inside it. */
  unwrap(frame: unknown): GeminiResponse;
  /** Told when the service refused the sign-in (status 401 or 403), so the next call signs in afresh. */
  signInRefused?(status: number): void;
};

/** A failure a route reports before any call is made (no key, sign-in expired, ...). */
export class RouteError extends Error {
  retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "RouteError";
    this.retryable = retryable;
  }
}

/** All effort words in order from least to most; used to find the nearest level a model has. */
export const effortOrder = ["minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The level of `levels` to use for the asked effort: the asked one if the model has it, else the
 * highest level below it, else the lowest level. Undefined when the model has no levels.
 */
export function pickEffort(levels: string[], asked: string): string | undefined {
  if (levels.includes(asked)) return asked;
  const want = effortOrder.indexOf(asked);
  const below = levels.filter((level) => effortOrder.indexOf(level) <= want);
  return below.at(-1) ?? levels[0];
}

/** Whether an HTTP status means that trying again later may help. */
export function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** The readable message inside an error body from Google, or the body itself. */
export function errorText(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    const error = (parsed as { error?: { message?: unknown } } | null)?.error;
    if (typeof error?.message === "string" && error.message) return error.message;
  } catch (problem) {
    // Not JSON: the plain body is the message. Say so only if the body is empty as well.
    if (!body.trim()) return `empty error body (${String(problem)})`;
  }
  return body.trim().slice(0, 2000);
}

/**
 * How long Google asks to wait before trying again, in seconds: the retry-after header, else the
 * retryDelay in the error body ("30s"), else "reset after 3h12m5s" in its words. Undefined when it says nothing.
 */
export function retryAfterSeconds(headers: Headers, body: string): number | undefined {
  const header = Number(headers.get("retry-after"));
  if (Number.isFinite(header) && header > 0) return header;
  const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body)?.[1];
  if (delay !== undefined) return Math.ceil(Number(delay));
  const words = /reset after (?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i.exec(body);
  if (!words || (words[1] ?? words[2] ?? words[3]) === undefined) return undefined;
  return Math.ceil(Number(words[1] ?? 0) * 3600 + Number(words[2] ?? 0) * 60 + Number(words[3] ?? 0));
}

/** Waits Google asks for above this many seconds mean a used-up quota, not a short rate limit. */
export const longWaitSeconds = 120;

/**
 * The usage limit a 429 from Google means, or undefined for a short rate limit (waited out and tried again):
 * Google asks to wait more than two minutes, or names a daily quota. resetAt is now plus the wait it asked for.
 */
export function usageLimitOf(status: number, headers: Headers, body: string, now = Date.now()): UsageLimit | undefined {
  if (status !== 429) return undefined;
  const wait = retryAfterSeconds(headers, body);
  const daily = /per[ _-]?day|daily/i.test(body);
  if (!daily && (wait === undefined || wait <= longWaitSeconds)) return undefined;
  return wait === undefined ? {} : { resetAt: now + wait * 1000 };
}
