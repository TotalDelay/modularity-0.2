// Where modules sit on a view's canvas (only the Context logic view for now): read the complete
// layout of an environment, or move some modules. A move publishes layout.changed.
import type { Router } from "../router.ts";
import { HttpError } from "../router.ts";
import { LAYOUT_VIEWS, readLayout, writeLayout } from "../../core/storage/layout.ts";
import type { LayoutView } from "../../core/storage/layout.ts";
import { bodyObject } from "./storage-routes.ts";
import type { StorageRouteDeps } from "./storage-routes.ts";

export function registerLayoutRoutes(router: Router, { store, publish }: StorageRouteDeps): void {
  // Layout writes read, merge and write one file: they run one at a time so none is lost.
  let queue: Promise<unknown> = Promise.resolve();
  function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work);
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  function viewOf(name: string): LayoutView {
    const view = LAYOUT_VIEWS.find((item) => item === name);
    if (!view) throw new HttpError(404, `There is no layout for a view called "${name}" (known: ${LAYOUT_VIEWS.join(", ")}).`);
    return view;
  }

  async function environmentAndModules(id: string) {
    const environment = await store.loadEnvironment(id);
    const modules = await store.listModules(environment.id);
    return { environment, moduleIds: modules.map((module) => module.id) };
  }

  router.add("GET", "/environments/:id/layout/:view", async ({ params }) => {
    const view = viewOf(params.view!);
    const { environment, moduleIds } = await environmentAndModules(params.id!);
    return { positions: await readLayout(store.dataDir, environment, view, moduleIds) };
  });

  router.add("PUT", "/environments/:id/layout/:view", async ({ params, body }) => {
    const view = viewOf(params.view!);
    const changes = bodyObject(body).positions;
    if (changes === undefined) throw new HttpError(400, 'The body needs "positions": { "<module id>": { "x": 0, "y": 0 } }');
    const positions = await oneAtATime(async () => {
      const { environment, moduleIds } = await environmentAndModules(params.id!);
      return await writeLayout(store.dataDir, environment, view, moduleIds, changes);
    });
    publish({ type: "layout.changed", environment: params.id!, view, modules: Object.keys(changes as object) });
    return { positions };
  });
}
