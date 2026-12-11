// Personal sign-in: a Google account signed in the way Google's Antigravity app does, sending
// through Google's Code Assist service. Removable: nothing outside this folder imports it, and the
// provider works without it. One account only; no switching, no other makers' models.
// The sign-in is kept in <data folder>/secrets/gemini-personal.json (format 1), written by login.ts.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelInfo } from "../../types.ts";
import { effortOrder, errorText, pickEffort, retryableStatus, RouteError } from "../route.ts";
import type { Fetch, GeminiRoute, RouteCall, RouteRequest } from "../route.ts";
import type { GeminiResponse } from "../wire.ts";

/** Google's Code Assist service, as the Antigravity app reaches it. */
export const personalBase = "https://daily-cloudcode-pa.googleapis.com/v1internal";

/** How the Antigravity app names itself to the service. */
export const personalUserAgent = "antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=1000335682)";

/** The project the service uses when the account reports none of its own. */
export const defaultProject = "aicode-consumers";

/** The environment variable the sign-in's Google OAuth client id is read from (it is not part of the code). */
export const clientIdVariable = "GEMINI_PERSONAL_CLIENT_ID";

/** The sign-in's client id from the environment; undefined when the variable is not set. */
export function personalClientId(env: Record<string, string | undefined> = process.env): string | undefined {
  return env[clientIdVariable]?.trim() || undefined;
}

/** Google's token address, for signing in and for renewing the access token. */
export const tokenUrl = "https://oauth2.googleapis.com/token";

/** What the sign-in file holds. expiresAt is in milliseconds since 1970. */
export type PersonalCredentials = {
  format: 1;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  clientId: string;
  clientSecret?: string;
  email?: string;
  project?: string;
};

/** Settings for the personal sign-in. */
export type PersonalOptions = { dataFolder: string; fetch?: Fetch };

/** Where the sign-in file lives inside a data folder. */
export function credentialsFile(dataFolder: string): string {
  return join(dataFolder, "secrets", "gemini-personal.json");
}

/** Reads the sign-in file; a missing file means "not signed in". */
export async function readCredentials(dataFolder: string): Promise<PersonalCredentials> {
  const file = credentialsFile(dataFolder);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (problem) {
    const missing = (problem as { code?: string }).code === "ENOENT";
    throw new RouteError(missing ? "not signed in to Google (personal sign-in)" : `cannot read ${file}: ${String(problem)}`, false);
  }
  let saved: Partial<PersonalCredentials>;
  try {
    saved = JSON.parse(text);
  } catch (problem) {
    throw new RouteError(`${file} is not valid JSON: ${String(problem)}`, false);
  }
  if (saved.format !== 1) throw new RouteError(`${file} has format ${String(saved.format)}; this version reads format 1`, false);
  if (!saved.refreshToken || !saved.clientId) throw new RouteError(`${file} lacks a refresh token or client id; sign in again`, false);
  return saved as PersonalCredentials;
}

/** Writes the sign-in file, readable only by this user. */
export async function writeCredentials(dataFolder: string, credentials: PersonalCredentials): Promise<void> {
  await mkdir(join(dataFolder, "secrets"), { recursive: true });
  await writeFile(credentialsFile(dataFolder), JSON.stringify(credentials, null, 2) + "\n", { mode: 0o600 });
}

/** Headers for a call to the Code Assist service. */
function serviceHeaders(accessToken: string): Record<string, string> {
  return { authorization: `Bearer ${accessToken}`, "content-type": "application/json", "user-agent": personalUserAgent };
}

/** A POST to the Code Assist service that must answer with JSON. */
async function callService(fetch: Fetch, method: string, accessToken: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${personalBase}:${method}`, { method: "POST", headers: serviceHeaders(accessToken), body: JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new RouteError(`Google's ${method} answered with status ${response.status}: ${errorText(text)}`, retryableStatus(response.status));
  return JSON.parse(text) as Record<string, unknown>;
}

type Tier = { id?: string; reasonCode?: string; validationUrl?: string };

/**
 * Asks the service which project the account uses, and takes the free tier if the account has
 * none yet (as the Antigravity app does after signing in). A required one-time verification of
 * the account is reported as an error carrying Google's verification address.
 */
export async function setUpAccount(fetch: Fetch, accessToken: string): Promise<string> {
  const metadata = { ideType: "ANTIGRAVITY" };
  const load = await callService(fetch, "loadCodeAssist", accessToken, { metadata });
  const current = (load.currentTier as Tier | undefined)?.id;
  const ineligible = (load.ineligibleTiers as Tier[] | undefined) ?? [];
  const verify = ineligible.find((tier) => tier.reasonCode === "VALIDATION_REQUIRED" && tier.validationUrl);
  if (verify && current !== "free-tier") {
    throw new RouteError(`Google asks for a one-time check of this account; open ${verify.validationUrl} and then try again`, false);
  }
  let project = typeof load.cloudaicompanionProject === "string" ? load.cloudaicompanionProject : undefined;
  const allowed = (load.allowedTiers as Tier[] | undefined) ?? [];
  if (allowed.some((tier) => tier.id === "free-tier") && current !== "free-tier") {
    const joined = await callService(fetch, "onboardUser", accessToken, { tierId: "free-tier", metadata });
    const inside = (joined.response as { cloudaicompanionProject?: { id?: string } } | undefined)?.cloudaicompanionProject?.id;
    const direct = typeof joined.cloudaicompanionProject === "string" ? joined.cloudaicompanionProject : undefined;
    project = inside ?? direct ?? project;
  }
  return project ?? defaultProject;
}

/** Effort words the service puts at the end of a model id ("gemini-x-high"). */
const effortSuffix = new RegExp(`-(${effortOrder.join("|")})$`);

type Listed = { displayName?: string; disabled?: boolean; modelProvider?: string };

/** Google's own models in the service's list, one entry per model with its effort levels. */
export function modelsFromList(list: Record<string, unknown>): ModelInfo[] {
  const listed = (list.models as Record<string, Listed> | undefined) ?? {};
  const sorts = (list.agentModelSorts as { groups?: { modelIds?: string[] }[] }[] | undefined) ?? [];
  const sorted = sorts.flatMap((sort) => (sort.groups ?? []).flatMap((group) => group.modelIds ?? []));
  const order = sorted.length ? sorted : Object.keys(listed);
  const byBase = new Map<string, ModelInfo>();
  for (const id of order) {
    const info = listed[id];
    if (!info || info.disabled || !id.startsWith("gemini-")) continue;
    if (info.modelProvider && !/google/i.test(info.modelProvider)) continue;
    const effort = effortSuffix.exec(id)?.[1];
    const base = effort ? id.slice(0, -(effort.length + 1)) : id;
    let model = byBase.get(base);
    if (!model) {
      const label = (info.displayName || base).replace(/\s*\((minimal|low|medium|high|xhigh|max)\)\s*$/i, "");
      model = { id: base, label, efforts: [], supports: { cachePins: false, images: true, thinking: true } };
      byBase.set(base, model);
    }
    if (effort && !model.efforts.includes(effort)) model.efforts.push(effort);
  }
  for (const model of byBase.values()) model.efforts.sort((a, b) => effortOrder.indexOf(a) - effortOrder.indexOf(b));
  return [...byBase.values()];
}

/** Makes the personal sign-in piece. */
export function createPersonalSignIn(options: PersonalOptions): GeminiRoute {
  const fetch = options.fetch ?? globalThis.fetch;
  let credentials: PersonalCredentials | undefined;
  let renewing: Promise<string> | undefined;
  let known: ModelInfo[] | undefined;

  async function renew(current: PersonalCredentials): Promise<string> {
    const form = new URLSearchParams({ client_id: current.clientId, refresh_token: current.refreshToken, grant_type: "refresh_token" });
    if (current.clientSecret) form.set("client_secret", current.clientSecret);
    const response = await fetch(tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() });
    const text = await response.text();
    if (!response.ok) {
      const lost = response.status === 400 || response.status === 401;
      throw new RouteError(`renewing the Google sign-in failed (status ${response.status}): ${errorText(text)}${lost ? "; sign in again" : ""}`, !lost);
    }
    const answer = JSON.parse(text) as { access_token?: string; expires_in?: number; refresh_token?: string };
    if (!answer.access_token) throw new RouteError("Google renewed the sign-in without an access token", true);
    const next: PersonalCredentials = {
      ...current,
      accessToken: answer.access_token,
      refreshToken: answer.refresh_token ?? current.refreshToken,
      expiresAt: Date.now() + (answer.expires_in ?? 3600) * 1000,
    };
    await writeCredentials(options.dataFolder, next);
    credentials = next;
    return next.accessToken;
  }

  async function accessToken(): Promise<string> {
    credentials ??= await readCredentials(options.dataFolder);
    if (credentials.accessToken && Date.now() < credentials.expiresAt - 60_000) return credentials.accessToken;
    renewing ??= renew(credentials).finally(() => {
      renewing = undefined;
    });
    return renewing;
  }

  async function project(token: string): Promise<string> {
    if (credentials?.project) return credentials.project;
    const found = await setUpAccount(fetch, token);
    if (credentials) {
      credentials = { ...credentials, project: found };
      await writeCredentials(options.dataFolder, credentials);
    }
    return found;
  }

  async function models(): Promise<ModelInfo[]> {
    const token = await accessToken();
    const list = await callService(fetch, "fetchAvailableModels", token, { project: await project(token) });
    known = modelsFromList(list);
    return structuredClone(known);
  }

  async function prepare(request: RouteRequest): Promise<RouteCall> {
    if (!request.model.startsWith("gemini-")) {
      throw new RouteError(`${request.model} is not one of Google's Gemini models`, false);
    }
    const token = await accessToken();
    const projectId = await project(token);
    if (!known) await models();
    // Effort is part of the model id on this service: the nearest level the model has.
    let model = request.model;
    const levels = known?.find((entry) => entry.id === model)?.efforts ?? [];
    const level = effortSuffix.test(model) ? undefined : pickEffort(levels, request.effort);
    if (level) model = `${model}-${level}`;
    const body = {
      project: projectId,
      model,
      requestType: "agent",
      userAgent: "antigravity",
      requestId: `agent-${randomUUID()}`,
      request: { model, ...request.body },
    };
    return { url: `${personalBase}:streamGenerateContent?alt=sse`, headers: serviceHeaders(token), body: JSON.stringify(body) };
  }

  return {
    label: "personal sign-in",
    models,
    prepare,
    unwrap: (frame) => ((frame as { response?: GeminiResponse }).response ?? frame) as GeminiResponse,
    signInRefused: (status) => {
      // Renew the access token on the next call; on 403 also ask again which project to use.
      if (credentials) credentials = { ...credentials, expiresAt: 0, ...(status === 403 ? { project: undefined } : {}) };
      known = undefined;
    },
  };
}
