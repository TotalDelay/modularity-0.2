// The Claude provider. It is given a sign-in piece (signin-official/ or signin-personal/) and
// keeps the rules at the top of providers/types.ts: pieces in exactly the given order, nothing
// of its own added, failures as an error event, abort ends with done "stopped".

import type { ModelInfo, Provider, ProviderEvent, ProviderRequest } from "../types.ts";
import type { ClaudePurpose, ClaudeRoute, ClaudeSignIn } from "./signin.ts";
import { readModelPage, type ClaudeModel } from "./models.ts";
import { buildBody, type ClaudeBody, type ReadImage } from "./request.ts";
import { readAnswer } from "./stream.ts";

export type ClaudeProviderOptions = {
  /** How requests are signed in; the app picks the piece. */
  signIn: ClaudeSignIn;
  /** Replaceable for tests; the default is the built-in fetch. */
  fetch?: typeof fetch;
  /** Where Claude's API is; the default is Anthropic's. */
  baseUrl?: string;
  /** Reads a picture file as base64; replaceable for tests. */
  readImage?: ReadImage;
};

/** The Claude provider; knownModels() is what the last model list said, used to fit effort and thinking. */
export type ClaudeProvider = Provider & { knownModels(): ModelInfo[] };

const apiVersion = "2023-06-01";

/** Bodies longer than this (in characters) turn on the long context window. */
const longContextSize = 600_000;
const longContextBeta = "context-1m-2025-08-07";

/** HTTP statuses where trying again may help. */
function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** The readable part of an error reply: Claude's own message when it sent one, else the start of the body. */
function errorText(body: string): string {
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.error?.message === "string") return parsed.error.message;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return body.slice(0, 500) || "no details";
}

function address(baseUrl: string, path: string, query: Record<string, string>): string {
  const url = new URL(path, baseUrl);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url.toString();
}

function headersFor(route: ClaudeRoute, extraBetas: string[]): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": apiVersion,
    ...route.headers,
  };
  const betas = [...route.betas, ...extraBetas];
  if (betas.length > 0) headers["anthropic-beta"] = betas.join(",");
  return headers;
}

function aborted(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

/** Makes the Claude provider with the given sign-in piece. */
export function createClaudeProvider(options: ClaudeProviderOptions): ClaudeProvider {
  const doFetch = options.fetch ?? fetch;
  const baseUrl = options.baseUrl ?? "https://api.anthropic.com";
  const signIn = options.signIn;
  const catalog = new Map<string, ClaudeModel>();

  async function* send(request: ProviderRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    const purpose: ClaudePurpose = { kind: "messages", model: request.model };
    // At most two attempts: the second only when the sign-in learned why the first was refused.
    for (let attempt = 1; ; attempt++) {
      if (signal.aborted) {
        yield { type: "done", reason: "stopped" };
        return;
      }
      let route: ClaudeRoute;
      let body: ClaudeBody;
      try {
        route = await signIn.prepare(purpose);
      } catch (error) {
        yield { type: "error", message: `Claude sign-in (${signIn.label}): ${(error as Error).message}`, retryable: false };
        return;
      }
      try {
        body = await buildBody(request, route.routeBlocks, catalog.get(request.model), options.readImage);
      } catch (error) {
        yield { type: "error", message: `Could not prepare the request to Claude: ${(error as Error).message}`, retryable: false };
        return;
      }
      const text = JSON.stringify(body);
      const headers = headersFor(route, text.length > longContextSize ? [longContextBeta] : []);
      headers.accept = "text/event-stream";
      let response: Response;
      try {
        response = await doFetch(address(baseUrl, "/v1/messages", route.query), { method: "POST", headers, body: text, signal });
      } catch (error) {
        if (aborted(error, signal)) {
          yield { type: "done", reason: "stopped" };
          return;
        }
        yield { type: "error", message: `Could not reach Claude: ${(error as Error).message}`, retryable: true };
        return;
      }
      if (response.ok && response.body) {
        yield* readAnswer(response.body, signal);
        return;
      }
      let reply: string;
      try {
        reply = await response.text();
      } catch (error) {
        if (aborted(error, signal)) {
          yield { type: "done", reason: "stopped" };
          return;
        }
        reply = `(the reply could not be read: ${(error as Error).message})`;
      }
      if (attempt === 1 && signIn.learnFromRefusal?.(purpose, response.status, reply)) continue;
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait = retryAfter > 0 ? ` (Claude asks to wait ${retryAfter} s)` : "";
      yield { type: "error", message: `Claude ${response.status}: ${errorText(reply)}${wait}`, retryable: retryableStatus(response.status) };
      return;
    }
  }

  async function models(): Promise<ModelInfo[]> {
    const route = await signIn.prepare({ kind: "models" });
    const found: ClaudeModel[] = [];
    let after = "";
    for (let page = 0; page < 10; page++) {
      const query: Record<string, string> = { ...route.query, limit: "100" };
      if (after !== "") query.after_id = after;
      const response = await doFetch(address(baseUrl, "/v1/models", query), { headers: headersFor(route, []) });
      const reply = await response.text();
      if (!response.ok) throw new Error(`Claude model list ${response.status}: ${errorText(reply)}`);
      const data = JSON.parse(reply);
      found.push(...readModelPage(data));
      if (!data.has_more || typeof data.last_id !== "string") break;
      after = data.last_id;
    }
    catalog.clear();
    for (const model of found) catalog.set(model.info.id, model);
    return found.map((model) => structuredClone(model.info));
  }

  return {
    id: "claude",
    label: "Claude",
    models,
    knownModels: () => [...catalog.values()].map((model) => structuredClone(model.info)),
    send: (request, signal) => send(request, signal),
  };
}
