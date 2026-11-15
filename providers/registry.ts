// Keeps the providers the app knows, by id. Nothing else: choosing and calling them is done elsewhere.

import type { Provider } from "./types.ts";

/** The list of known providers. */
export type ProviderRegistry = {
  register(provider: Provider): void;
  list(): Provider[];
  get(id: string): Provider | undefined;
};

/** Makes an empty registry; register() refuses a second provider with the same id. */
export function createProviderRegistry(): ProviderRegistry {
  const byId = new Map<string, Provider>();
  return {
    register(provider) {
      if (provider.id === "") throw new Error("provider registry: a provider needs an id");
      if (byId.has(provider.id)) throw new Error(`provider registry: "${provider.id}" is already registered`);
      byId.set(provider.id, provider);
    },
    list: () => [...byId.values()],
    get: (id) => byId.get(id),
  };
}
