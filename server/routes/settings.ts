// The instance's settings: read them, change any part of them. A change is saved first, then the providers are
// built again from it. Settings never hold a secret, so nothing secret can come back from here.
import type { Router } from "../router.ts";
import type { SettingsKeeper } from "../settings.ts";
import type { ProviderSetup } from "../provider-setup.ts";
import type { LiveEvent } from "../events.ts";
import { bodyObject } from "./storage-routes.ts";

export type SettingsRouteDeps = {
  settings: SettingsKeeper;
  providers: ProviderSetup;
  publish(event: LiveEvent): void;
};

export function registerSettingsRoutes(router: Router, { settings, providers, publish }: SettingsRouteDeps): void {
  router.add("GET", "/settings", () => ({ settings: settings.get() }));

  router.add("PUT", "/settings", async ({ body }) => {
    const next = await settings.change(bodyObject(body));
    publish({ type: "settings.changed", settings: next });
    await providers.apply(next);
    publish({ type: "providers.changed" });
    return { settings: next };
  });
}
