// A module's files: list, read one, write one, delete one. The file's path travels in the query
// (?path=notes/plan.md, encoded), so it may hold "/"; storage checks it stays inside the module.
// Every change publishes module.files.changed.
import type { Router } from "../router.ts";
import { HttpError } from "../router.ts";
import { bodyObject, requiredQuery } from "./storage-routes.ts";
import type { StorageRouteDeps } from "./storage-routes.ts";

export function registerModuleFileRoutes(router: Router, { store, publish }: StorageRouteDeps): void {
  router.add("GET", "/modules/:id/files", async ({ params }) => ({ files: await store.listModuleFiles(params.id!) }));

  router.add("GET", "/modules/:id/file", async ({ params, query }) => {
    const path = requiredQuery(query, "path", "file path");
    return { path, text: await store.readModuleFile(params.id!, path) };
  });

  router.add("PUT", "/modules/:id/file", async ({ params, query, body }) => {
    const path = requiredQuery(query, "path", "file path");
    const text = bodyObject(body).text;
    if (typeof text !== "string") throw new HttpError(400, 'The body needs "text": the file\'s content as text');
    const module = await store.loadModule(params.id!);
    await store.writeModuleFile(module.id, path, text);
    publish({ type: "module.files.changed", environment: module.environmentId, module: module.id, path });
    return { ok: true };
  });

  router.add("DELETE", "/modules/:id/file", async ({ params, query }) => {
    const path = requiredQuery(query, "path", "file path");
    const module = await store.loadModule(params.id!);
    await store.deleteModuleFile(module.id, path);
    publish({ type: "module.files.changed", environment: module.environmentId, module: module.id, path, deleted: true });
    return { ok: true };
  });
}
