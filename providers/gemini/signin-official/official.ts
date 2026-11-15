// Sign-in with an API key against Google's public Gemini API (generativelanguage.googleapis.com).
// The key is read on every call, first from <data folder>/secrets/gemini-api-key.json
// ({ "format": 1, "apiKey": "..." }), else from the GEMINI_API_KEY environment variable.
// Google's public API has no cache marks inside a request, so cache pins are not supported.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelInfo } from "../../types.ts";
import { errorText, pickEffort, retryableStatus, RouteError } from "../route.ts";
import type { Fetch, GeminiRoute, RouteCall, RouteRequest } from "../route.ts";
import type { GeminiResponse, GeminiThinkingConfig } from "../wire.ts";

/** Google's public Gemini API. */
export const officialBase = "https://generativelanguage.googleapis.com/v1beta";

/** The environment variable the key is taken from when the data folder has none. */
export const apiKeyVariable = "GEMINI_API_KEY";

/** Settings for the API key sign-in; env defaults to the process environment. */
export type OfficialOptions = { dataFolder: string; fetch?: Fetch; env?: Record<string, string | undefined> };

/** Where the key file lives inside a data folder. */
export function apiKeyFile(dataFolder: string): string {
  return join(dataFolder, "secrets", "gemini-api-key.json");
}

/** Saves the key into the data folder, readable only by this user. */
export async function saveApiKey(dataFolder: string, apiKey: string): Promise<void> {
  const file = apiKeyFile(dataFolder);
  await mkdir(join(dataFolder, "secrets"), { recursive: true });
  await writeFile(file, JSON.stringify({ format: 1, apiKey }, null, 2) + "\n", { mode: 0o600 });
}

async function readApiKey(options: OfficialOptions): Promise<string> {
  const file = apiKeyFile(options.dataFolder);
  let text: string | undefined;
  try {
    text = await readFile(file, "utf8");
  } catch (problem) {
    if ((problem as { code?: string }).code !== "ENOENT") {
      throw new RouteError(`cannot read ${file}: ${String(problem)}`, false);
    }
  }
  if (text !== undefined) {
    let saved: { format?: unknown; apiKey?: unknown };
    try {
      saved = JSON.parse(text);
    } catch (problem) {
      throw new RouteError(`${file} is not valid JSON: ${String(problem)}`, false);
    }
    if (saved.format !== 1) throw new RouteError(`${file} has format ${String(saved.format)}; this version reads format 1`, false);
    if (typeof saved.apiKey === "string" && saved.apiKey) return saved.apiKey;
    throw new RouteError(`${file} has no apiKey`, false);
  }
  const fromEnv = (options.env ?? process.env)[apiKeyVariable];
  if (fromEnv) return fromEnv;
  throw new RouteError(`no Gemini API key: save one in ${file} or set ${apiKeyVariable}`, false);
}

/** The version number in a Gemini model id ("gemini-2.5-pro" gives 2.5), or 0 if it has none. */
function versionOf(model: string): number {
  const found = /^gemini-(\d+(?:\.\d+)?)/.exec(model);
  return found ? Number(found[1]) : 0;
}

/** The effort levels a model takes: thinking levels from version 3, thinking budgets for 2.5. */
export function officialEfforts(model: string): string[] {
  const version = versionOf(model);
  if (version >= 3) return /flash|lite/.test(model) ? ["minimal", "low", "medium", "high"] : ["low", "high"];
  if (version >= 2.5) return ["low", "medium", "high"];
  return [];
}

const budgets: Record<string, number> = { low: 1024, medium: 8192, high: 24576 };

/** How much the model thinks for an effort; undefined for models that do not think. */
export function officialThinking(model: string, effort: string): GeminiThinkingConfig | undefined {
  const level = pickEffort(officialEfforts(model), effort);
  if (level === undefined) return undefined;
  if (versionOf(model) >= 3) return { includeThoughts: true, thinkingLevel: level };
  return { includeThoughts: true, thinkingBudget: budgets[level] ?? budgets.medium };
}

/** Model kinds in Google's list that are not chat models. */
const notChat = /embedding|tts|image|live|audio|native|robotics|computer-use|aqa/;

type ListedModel = { name?: string; displayName?: string; supportedGenerationMethods?: string[]; thinking?: boolean };

/** Makes the API key sign-in piece. */
export function createOfficialSignIn(options: OfficialOptions): GeminiRoute {
  const fetch = options.fetch ?? globalThis.fetch;

  async function models(): Promise<ModelInfo[]> {
    const key = await readApiKey(options);
    const found: ModelInfo[] = [];
    let page = "";
    do {
      const url = `${officialBase}/models?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`;
      const response = await fetch(url, { method: "GET", headers: { "x-goog-api-key": key } });
      const text = await response.text();
      if (!response.ok) {
        throw new RouteError(`Google's model list answered with status ${response.status}: ${errorText(text)}`, retryableStatus(response.status));
      }
      const list = JSON.parse(text) as { models?: ListedModel[]; nextPageToken?: string };
      for (const listed of list.models ?? []) {
        const id = (listed.name ?? "").replace(/^models\//, "");
        if (!id.startsWith("gemini-") || notChat.test(id)) continue;
        if (!(listed.supportedGenerationMethods ?? []).includes("generateContent")) continue;
        const efforts = officialEfforts(id);
        found.push({
          id,
          label: listed.displayName || id,
          efforts,
          supports: { cachePins: false, images: true, thinking: listed.thinking ?? efforts.length > 0 },
        });
      }
      page = list.nextPageToken ?? "";
    } while (page);
    return found;
  }

  async function prepare(request: RouteRequest): Promise<RouteCall> {
    if (!request.model.startsWith("gemini-")) {
      throw new RouteError(`${request.model} is not one of Google's Gemini models`, false);
    }
    const key = await readApiKey(options);
    const body = structuredClone(request.body);
    const thinking = officialThinking(request.model, request.effort);
    if (thinking) body.generationConfig.thinkingConfig = thinking;
    else delete body.generationConfig.thinkingConfig;
    return {
      url: `${officialBase}/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`,
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
    };
  }

  return {
    label: "API key",
    models,
    prepare,
    unwrap: (frame) => frame as GeminiResponse,
  };
}
