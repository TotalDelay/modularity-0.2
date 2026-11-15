/// <reference lib="dom" />
// The providers (GET /providers) and each provider's models (GET /providers/:id/models) as the page last
// read them, shared by every view, so ten agents on one provider ask for its models once. A reading that
// failed keeps the server's words. Everything is read again after providers.changed, settings.changed and
// a reconnection; listeners hear when something they may show has changed.
import { ApiError, api, messageOf } from "./api.ts";
import { onLiveEvent } from "../live.ts";
import type { ProviderStatus } from "../provider-setup/types.ts";
import type { ModelInfo } from "../../providers/types.ts";

/** A list as the page holds it: not read yet, being read, read, or the server's words why not. */
export type Reading<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "failed"; message: string; status: number };

export type ModelList = { models: ModelInfo[]; problem: string | null };

let providers: Reading<ProviderStatus[]> | null = null;
const models = new Map<string, Reading<ModelList>>();
const listeners = new Set<() => void>();
let generation = 0;

const statusOf = (error: unknown) => (error instanceof ApiError ? error.status : 0);

function tell(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch (error) { console.error("provider list listener failed", error); }
  }
}

/** Hears every change of what is known; returns a function that stops listening. */
export function onProviderLists(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The providers as known now; starts a reading when none was made. */
export function providerList(): Reading<ProviderStatus[]> {
  if (!providers) void readProviders();
  return providers ?? { state: "loading" };
}

/** One provider's models as known now; starts a reading when none was made (or `again` after a failure). */
export function modelList(providerId: string, again = false): Reading<ModelList> {
  const known = models.get(providerId);
  if (!known || (again && known.state === "failed")) void readModels(providerId);
  return models.get(providerId) ?? { state: "loading" };
}

async function readProviders(): Promise<void> {
  const mine = generation;
  providers = { state: "loading" };
  try {
    const answer = await api<{ providers: ProviderStatus[] }>("GET", "/providers");
    if (mine !== generation) return;
    providers = { state: "ready", value: answer.providers };
  } catch (error) {
    if (mine !== generation) return;
    providers = { state: "failed", message: messageOf(error), status: statusOf(error) };
  }
  tell();
}

async function readModels(providerId: string): Promise<void> {
  const mine = generation;
  // No telling here: the caller gets "loading" back at once (and may be in the middle of drawing).
  models.set(providerId, { state: "loading" });
  try {
    const answer = await api<ModelList>("GET", `/providers/${encodeURIComponent(providerId)}/models`);
    if (mine !== generation) return;
    models.set(providerId, { state: "ready", value: { models: answer.models, problem: answer.problem ?? null } });
  } catch (error) {
    if (mine !== generation) return;
    models.set(providerId, { state: "failed", message: messageOf(error), status: statusOf(error) });
  }
  tell();
}

/** Forgets everything; what is shown again is read again. */
export function forgetProviderLists(): void {
  generation++;
  providers = null;
  models.clear();
  tell();
}

onLiveEvent((event) => {
  if (event.type === "providers.changed" || event.type === "settings.changed" || event.type === "reconnected") forgetProviderLists();
});
