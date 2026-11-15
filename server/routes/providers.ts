// Providers: their sign-in state, their models, saving an API key, Google's browser sign-in for Gemini's personal
// route, and the pieces Claude's sign-in route itself adds. No route ever answers with a key or a token.
import type { Router } from "../router.ts";
import { HttpError } from "../router.ts";
import type { ProviderSetup } from "../provider-setup.ts";
import { isClaude } from "../provider-setup.ts";
import type { LiveEvent } from "../events.ts";
import { bodyObject, requiredQuery } from "./storage-routes.ts";

export type ProviderRouteDeps = {
  providers: ProviderSetup;
  publish(event: LiveEvent): void;
};

const plain = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function registerProviderRoutes(router: Router, { providers, publish }: ProviderRouteDeps): void {
  router.add("GET", "/providers", async () => ({ providers: await providers.statuses() }));

  router.add("GET", "/providers/:id", async ({ params }) => ({ provider: await providers.status(params.id!) }));

  router.add("GET", "/providers/:id/models", async ({ params }) => {
    const provider = await providers.provider(params.id!);
    let models;
    try {
      models = await provider.models();
    } catch (error) {
      throw new HttpError(502, `The model list of ${provider.label} could not be read: ${plain(error)}`);
    }
    const problem = isClaude(provider) ? provider.modelListProblem() ?? null : null;
    return { models, problem };
  });

  router.add("PUT", "/providers/:id/api-key", async ({ params, body }) => {
    const apiKey = bodyObject(body).apiKey;
    if (typeof apiKey !== "string") throw new HttpError(400, "Send the key as { \"apiKey\": \"...\" }");
    await providers.saveApiKey(params.id!, apiKey);
    publish({ type: "providers.changed" });
    const status = await providers.status(params.id!);
    return { apiKeySet: status.apiKey?.set ?? false };
  });

  // What the sign-in route puts before the pieces for this model, as pieces (empty for the official route
  // and when Claude is off). The page shows them in "What it gets" and in a call's "what was sent".
  router.add("GET", "/providers/claude/route-pieces", async ({ query }) => {
    const model = requiredQuery(query, "model", "model id");
    const status = await providers.status("claude");
    if (status.signIn === "off") return { signIn: "off", pieces: [] };
    const provider = await providers.provider("claude");
    if (!isClaude(provider)) throw new HttpError(500, "The provider registered as claude is not the Claude provider");
    try {
      return { signIn: status.signIn, pieces: await provider.routePieces(model) };
    } catch (error) {
      throw new HttpError(409, `Claude's sign-in cannot say what it adds: ${plain(error)}`);
    }
  });

  // Starts Google's browser sign-in for Gemini's personal route: open the answered address in a browser.
  // provider.login { provider: "gemini", ok, account? | message? } follows when it finished or failed.
  router.add("POST", "/providers/gemini/login", async () => await providers.startGeminiLogin());

  router.add("DELETE", "/providers/gemini/login", () => ({ cancelled: providers.cancelGeminiLogin() }));
}
