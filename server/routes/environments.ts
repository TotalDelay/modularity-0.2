// Environments: list, create, load one (with its modules and wires), rename, describe, delete.
// Every change publishes environment.changed.
import type { Router } from "../router.ts";
import { withStatus } from "../router.ts";
import { bodyObject } from "./storage-routes.ts";
import type { StorageRouteDeps } from "./storage-routes.ts";

export function registerEnvironmentRoutes(router: Router, { store, publish }: StorageRouteDeps): void {
  const changed = (environment: string, deleted?: true) =>
    publish({ type: "environment.changed", environment, ...(deleted ? { deleted } : {}) });

  router.add("GET", "/environments", async () => ({ environments: await store.listEnvironments() }));

  router.add("POST", "/environments", async ({ body }) => {
    const input = bodyObject(body);
    const environment = await store.createEnvironment({
      name: input.name as string,
      description: input.description as string | undefined,
    });
    changed(environment.id);
    return withStatus(201, { environment });
  });

  router.add("GET", "/environments/:id", async ({ params }) => {
    const environment = await store.loadEnvironment(params.id!);
    const [modules, wires] = await Promise.all([store.listModules(environment.id), store.listWires(environment.id)]);
    return { environment, modules, wires };
  });

  router.add("PUT", "/environments/:id/name", async ({ params, body }) => {
    const environment = await store.renameEnvironment(params.id!, bodyObject(body).name as string);
    changed(environment.id);
    return { environment };
  });

  router.add("PUT", "/environments/:id/description", async ({ params, body }) => {
    const environment = await store.setEnvironmentDescription(params.id!, bodyObject(body).description as string);
    changed(environment.id);
    return { environment };
  });

  router.add("DELETE", "/environments/:id", async ({ params }) => {
    await store.deleteEnvironment(params.id!);
    changed(params.id!, true);
    return { ok: true };
  });
}
