// The Gemini provider: Google's own models through one sign-in piece (a route) given by the app.
// The provider translates the request (translate.ts), lets the route sign in and wrap it
// (route.ts), and turns the streamed answer into provider events (stream.ts).

import type { ImageLimits, Provider, ProviderEvent, ProviderRequest } from "../types.ts";
import { errorText, retryAfterSeconds, retryableStatus, RouteError, usageLimitOf } from "./route.ts";
import type { Fetch, GeminiRoute, RouteCall } from "./route.ts";
import { AnswerReader, sseData, streamError } from "./stream.ts";
import { toGeminiRequest } from "./translate.ts";

/** Settings for a Gemini provider; signIn is the route from signin-official/ or signin-personal/. */
export type GeminiOptions = { signIn: GeminiRoute; fetch?: Fetch; id?: string; label?: string };

/**
 * Gemini's picture limits as this app keeps them: Google scales every picture down to 3072 px a side itself, so
 * larger ones only cost bytes; 3.75 MB per picture keeps several pictures inside Google's 20 MB per request.
 */
export const geminiImageLimits: ImageLimits = { maxSide: 3072, maxBytes: Math.floor((5 * 1024 * 1024 * 3) / 4) };

const stopped: ProviderEvent = { type: "done", reason: "stopped" };

function failure(message: string, retryable: boolean): ProviderEvent {
  return { type: "error", message, retryable };
}

function describe(problem: unknown): string {
  return problem instanceof Error ? problem.message : String(problem);
}

async function* answer(route: GeminiRoute, fetch: Fetch, request: ProviderRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
  const where = `Gemini (${route.label}, ${request.model})`;
  if (signal.aborted) return yield stopped;

  let call: RouteCall;
  try {
    const body = await toGeminiRequest(request);
    call = await route.prepare({ model: request.model, effort: request.effort, body, signal });
  } catch (problem) {
    if (signal.aborted) return yield stopped;
    const retryable = problem instanceof RouteError ? problem.retryable : false;
    return yield failure(`${where}: ${describe(problem)}`, retryable);
  }
  if (signal.aborted) return yield stopped;

  let response: Response;
  try {
    response = await fetch(call.url, { method: "POST", headers: call.headers, body: call.body, signal });
  } catch (problem) {
    if (signal.aborted) return yield stopped;
    return yield failure(`${where}: could not reach Google: ${describe(problem)}`, true);
  }

  if (!response.ok || !response.body) {
    let text: string;
    try {
      text = await response.text();
    } catch (problem) {
      if (signal.aborted) return yield stopped;
      text = `(the error body could not be read: ${describe(problem)})`;
    }
    const refused = response.status === 401 || response.status === 403;
    if (refused) route.signInRefused?.(response.status);
    const status = response.ok ? "an empty answer" : `status ${response.status}`;
    const retryable = response.ok || retryableStatus(response.status) || (refused && !!route.signInRefused);
    const wait = retryAfterSeconds(response.headers, text);
    const after = wait === undefined ? "" : ` (retry after ${wait} s)`;
    const usageLimit = usageLimitOf(response.status, response.headers, text);
    if (usageLimit) return yield { type: "error", message: `${where}: the usage limit is reached: ${errorText(text)}`, retryable: false, usageLimit };
    return yield failure(`${where}: Google answered with ${status}: ${errorText(text)}${after}`, retryable);
  }

  const reader = new AnswerReader();
  try {
    for await (const data of sseData(response.body, signal)) {
      let frame: unknown;
      try {
        frame = JSON.parse(data);
      } catch (problem) {
        return yield failure(`${where}: Google sent a chunk that is not JSON (${describe(problem)}): ${data.slice(0, 200)}`, true);
      }
      const error = streamError(frame);
      if (error) {
        const code = typeof error.code === "number" ? error.code : 500;
        return yield failure(`${where}: ${error.message ?? error.status ?? "error inside the answer"}`, retryableStatus(code));
      }
      for (const event of reader.read(route.unwrap(frame))) {
        if (signal.aborted) break;
        yield event;
      }
      if (signal.aborted) break;
    }
  } catch (problem) {
    if (!signal.aborted) {
      return yield failure(`${where}: the answer stream broke off: ${describe(problem)}`, true);
    }
  }

  if (!signal.aborted) yield* reader.finish();
  const usage = reader.usageEvent();
  if (usage) yield usage;
  if (signal.aborted) return yield stopped;
  yield reader.endEvent();
}

/** Makes the Gemini provider for one sign-in piece. */
export function createGeminiProvider(options: GeminiOptions): Provider {
  const route = options.signIn;
  const fetch = options.fetch ?? globalThis.fetch;
  return {
    id: options.id ?? "gemini",
    label: options.label ?? "Gemini",
    imageLimits: { ...geminiImageLimits },
    models: () => route.models(),
    send: (request, signal) => answer(route, fetch, request, signal),
  };
}
