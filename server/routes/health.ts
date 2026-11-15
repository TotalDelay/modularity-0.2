// GET /health: which app this is, its version and its data folder.
import type { Router } from "../router.ts";
import { APP_NAME, APP_VERSION } from "../about.ts";

export function registerHealthRoutes(router: Router, deps: { dataDir: string }): void {
  router.add("GET", "/health", () => ({ app: APP_NAME, version: APP_VERSION, dataFolder: deps.dataDir }));
}
