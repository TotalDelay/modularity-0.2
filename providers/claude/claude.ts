// The Claude provider. It is given a sign-in piece (signin-official/ or signin-personal/) and
// keeps the rules at the top of providers/types.ts: pieces in exactly the given order, nothing
// of its own added, failures as an error event, abort ends with done "stopped".

import fs from "node:fs/promises";
import path from "node:path";
import type { ImageLimits, ModelInfo, Piece, Provider, ProviderEvent, ProviderRequest } from "../types.ts";
import type { ClaudePurpose, ClaudeRoute, ClaudeSignIn } from "./signin.ts";
import { claudeCacheRules } from "./cache-rules.ts";
import { usageLimitOf } from "./limits.ts";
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
  /**
   * Where the last model list is kept (the app gives a file in the data folder), so the menus and the
   * effort and thinking settings work at start and when the list cannot be read.
   */
  modelListFile?: string;
};

/** The Claude provider, with what it knows beyond the Provider interface. */
export type ClaudeProvider = Provider & {
  /** What the last model list said (live or saved); used to fit effort and thinking. */
  knownModels(): ModelInfo[];
  /** Why the last model list came from the saved file instead of Claude, or could not be saved; undefined when all went well. */
  modelListProblem(): string | undefined;
  /** The blocks the sign-in route puts before the pieces for this model, as pieces the app can show. */
  routePieces(model: string): Promise<Piece[]>;
};

const modelListFormat = 1;

/**
 * Claude's picture limits: 5 MB per picture as sent (base64, so 3.75 MB of file), and 2000 px a side when a
 * request holds many pictures (8000 px otherwise). 2000 px is used always: Claude itself scales pictures down
 * below that size before reading them, so nothing is lost, and a session never meets the many-pictures limit.
 */
export const claudeImageLimits: ImageLimits = { maxSide: 2000, maxBytes: Math.floor((5 * 1024 * 1024 * 3) / 4) };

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
  let problem: string | undefined;
  let savedTried = false;

  function fillCatalog(models: ClaudeModel[]): void {
    catalog.clear();
    for (const model of models) catalog.set(model.info.id, model);
  }

  /** Reads the saved model list; undefined when there is none. Throws when the file is broken. */
  async function readSaved(): Promise<ClaudeModel[] | undefined> {
    if (options.modelListFile === undefined) return undefined;
    let text: string;
    try {
      text = await fs.readFile(options.modelListFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const saved = JSON.parse(text) as { format?: unknown; models?: ClaudeModel[] };
    if (saved.format !== modelListFormat || !Array.isArray(saved.models)) {
      throw new Error(`the saved Claude model list ${options.modelListFile} has format ${String(saved.format)}, expected ${modelListFormat}`);
    }
    return saved.models;
  }

  async function save(models: ClaudeModel[]): Promise<void> {
    if (options.modelListFile === undefined) return;
    await fs.mkdir(path.dirname(options.modelListFile), { recursive: true });
    const temporary = `${options.modelListFile}.${process.pid}.new`;
    await fs.writeFile(temporary, JSON.stringify({ format: modelListFormat, saved: new Date().toISOString(), models }, null, 2) + "\n");
    await fs.rename(temporary, options.modelListFile);
  }

  /** Before the first send, the saved list tells effort and thinking if no live list was read yet. */
  async function useSavedOnce(): Promise<void> {
    if (savedTried || catalog.size > 0) return;
    savedTried = true;
    try {
      const saved = await readSaved();
      if (saved) fillCatalog(saved);
    } catch (error) {
      problem = `Could not read the saved Claude model list: ${(error as Error).message}`;
    }
  }

  async function* send(request: ProviderRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    const purpose: ClaudePurpose = { kind: "messages", model: request.model };
    let reported = false;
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
      await useSavedOnce();
      try {
        body = await buildBody(request, route.routeBlocks, catalog.get(request.model), options.readImage);
      } catch (error) {
        yield { type: "error", message: `Could not prepare the request to Claude: ${(error as Error).message}`, retryable: false };
        return;
      }
      // The route's own blocks are text the model receives that is not a piece: report it before sending.
      // A second attempt reports again only when it differs from the first (none then, so none now is no news).
      if (route.routeBlocks.length > 0 || reported) yield { type: "routePieces", pieces: piecesOf(route) };
      reported = route.routeBlocks.length > 0;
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
      const message = `Claude ${response.status}: ${errorText(reply)}${wait}`;
      const usageLimit = usageLimitOf(response.status, response.headers);
      if (usageLimit) {
        yield { type: "error", message: `Claude's usage limit is reached: ${errorText(reply)}`, retryable: false, usageLimit };
        return;
      }
      yield { type: "error", message, retryable: retryableStatus(response.status) };
      return;
    }
  }

  /** The live list from Claude, page by page. */
  async function readLive(): Promise<ClaudeModel[]> {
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
    return found;
  }

  /** The live list; when Claude cannot be asked, the saved list (and modelListProblem() says why); else the error. */
  async function models(): Promise<ModelInfo[]> {
    let found: ClaudeModel[];
    try {
      found = await readLive();
    } catch (error) {
      let saved: ClaudeModel[] | undefined;
      try {
        saved = await readSaved();
      } catch (savedError) {
        throw new Error(`${(error as Error).message}; and ${(savedError as Error).message}`);
      }
      if (saved === undefined) throw error;
      problem = `The Claude model list is the saved one, because Claude could not be asked: ${(error as Error).message}`;
      fillCatalog(saved);
      return saved.map((model) => structuredClone(model.info));
    }
    fillCatalog(found);
    problem = undefined;
    try {
      await save(found);
    } catch (error) {
      problem = `Could not save the Claude model list: ${(error as Error).message}`;
    }
    return found.map((model) => structuredClone(model.info));
  }

  /** The route's blocks as pieces, labelled with the sign-in route that requires them. */
  function piecesOf(route: ClaudeRoute): Piece[] {
    const source = { id: `signin-${signIn.id}`, label: `${signIn.label} (required by this sign-in route)` };
    return route.routeBlocks.map((text) => ({ text, source }));
  }

  async function routePieces(model: string): Promise<Piece[]> {
    return piecesOf(await signIn.prepare({ kind: "messages", model }));
  }

  return {
    id: "claude",
    label: "Claude",
    imageLimits: { ...claudeImageLimits },
    cacheRules: claudeCacheRules,
    models,
    knownModels: () => [...catalog.values()].map((model) => structuredClone(model.info)),
    modelListProblem: () => problem,
    routePieces,
    send: (request, signal) => send(request, signal),
  };
}
