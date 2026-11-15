// What an agent gets: the context assembled for one agent module from the wires into it in one
// environment, exactly as it will be sent (pieces) and as the screen shows it (report), with its cache pins
// checked against the agent's provider and their warmth per model (core/cache/report.ts).
// Also: rebuilding the cache warmth from the call files. Reading is pure; nothing is published.
import type { Router } from "../router.ts";
import { HttpError } from "../router.ts";
import { agentAssembly } from "../../core/cache/report.ts";
import type { Warmth } from "../../core/cache/warmth.ts";
import type { ProviderRegistry } from "../../providers/registry.ts";
import type { StorageRouteDeps } from "./storage-routes.ts";

export type AssemblyRouteDeps = Pick<StorageRouteDeps, "store"> & { providers: ProviderRegistry; warmth: Warmth };

export function registerAssemblyRoutes(router: Router, { store, providers, warmth }: AssemblyRouteDeps): void {
  router.add("GET", "/environments/:id/assembly/:agentId", async ({ params }) => {
    // Checks the environment first, so a wrong environment id says so (not-found) before anything else.
    const environment = await store.loadEnvironment(params.id!);
    const agent = await store.loadModule(params.agentId!);
    if (agent.environmentId !== environment.id) {
      throw new HttpError(404, `The module "${agent.label}" is not in the environment "${environment.name}".`);
    }
    return await agentAssembly({ store, providers, warmth }, environment.id, agent.id);
  });

  router.add("POST", "/cache-warmth/rebuild", async () => ({ problems: await warmth.rebuild() }));
}
