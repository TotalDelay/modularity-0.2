// What an agent gets: the context assembled for one agent module from the wires into it in one
// environment, exactly as it will be sent (pieces) and as the screen shows it (report).
// Pure reading; nothing is published.
import type { Router } from "../router.ts";
import { HttpError } from "../router.ts";
import { assembleContext } from "../../core/assembly/assemble.ts";
import type { StorageRouteDeps } from "./storage-routes.ts";

export function registerAssemblyRoutes(router: Router, { store }: Pick<StorageRouteDeps, "store">): void {
  router.add("GET", "/environments/:id/assembly/:agentId", async ({ params }) => {
    // Checks the environment first, so a wrong environment id says so (not-found) before anything else.
    const environment = await store.loadEnvironment(params.id!);
    const agent = await store.loadModule(params.agentId!);
    if (agent.environmentId !== environment.id) {
      throw new HttpError(404, `The module "${agent.label}" is not in the environment "${environment.name}".`);
    }
    return await assembleContext(store, environment.id, agent.id);
  });
}
