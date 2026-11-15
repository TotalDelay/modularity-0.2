// Modules: create one in an environment, load, rename, set settings, delete.
// Every change publishes module.changed; a deleted module also names the wires that went with it.
import type { Router } from "../router.ts";
import { withStatus } from "../router.ts";
import type { AgentSettings, ContextSettings, NewModule } from "../../core/storage/types.ts";
import { bodyObject } from "./storage-routes.ts";
import type { StorageRouteDeps } from "./storage-routes.ts";

export function registerModuleRoutes(router: Router, { store, publish }: StorageRouteDeps): void {
  router.add("POST", "/environments/:id/modules", async ({ params, body }) => {
    const input = bodyObject(body);
    // Storage checks kind, label and settings and refuses anything else with a plain message.
    const module = await store.createModule(params.id!, {
      kind: input.kind,
      label: input.label,
      settings: input.settings,
    } as NewModule);
    publish({ type: "module.changed", environment: module.environmentId, module: module.id });
    return withStatus(201, { module });
  });

  router.add("GET", "/modules/:id", async ({ params }) => ({ module: await store.loadModule(params.id!) }));

  router.add("PUT", "/modules/:id/label", async ({ params, body }) => {
    const module = await store.renameModule(params.id!, bodyObject(body).label as string);
    publish({ type: "module.changed", environment: module.environmentId, module: module.id });
    return { module };
  });

  router.add("PUT", "/modules/:id/settings", async ({ params, body }) => {
    const settings = bodyObject(body).settings as AgentSettings | ContextSettings;
    const module = await store.setModuleSettings(params.id!, settings);
    publish({ type: "module.changed", environment: module.environmentId, module: module.id });
    return { module };
  });

  router.add("DELETE", "/modules/:id", async ({ params }) => {
    const module = await store.loadModule(params.id!);
    // Storage removes every wire that starts or ends here; name them so pages drop them too.
    const touching = (await store.listWires(module.environmentId))
      .filter((wire) => wire.from === module.id || wire.to === module.id)
      .map((wire) => wire.id);
    await store.deleteModule(module.id);
    publish({ type: "module.changed", environment: module.environmentId, module: module.id, deleted: true, wires: touching });
    return { ok: true };
  });
}
