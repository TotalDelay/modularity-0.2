// Puts the server together: claims the data folder, opens its storage, answers HTTP on this computer only, serves
// the page from ui/ and keeps the live event stream. Other parts register routes on `router`
// and send live events with `publish`.
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { claimDataFolder } from "./instance.ts";
import { createRouter, HttpError, sendJson } from "./router.ts";
import type { Router } from "./router.ts";
import { createEventStream } from "./events.ts";
import type { LiveEvent } from "./events.ts";
import { createStaticFiles } from "./static.ts";
import { openSettings } from "./settings.ts";
import type { SettingsKeeper } from "./settings.ts";
import { createProviderSetup } from "./provider-setup.ts";
import type { Env, ProviderSetup } from "./provider-setup.ts";
import { createTestOnlyProvider } from "./fake-provider.ts";
import type { FakeStep } from "../providers/fake/fake.ts";
import { registerSettingsRoutes } from "./routes/settings.ts";
import { registerProviderRoutes } from "./routes/providers.ts";
import { registerSessionRoutes } from "./routes/sessions.ts";
import { openSessions } from "../core/session/sessions.ts";
import type { Sessions } from "../core/session/sessions.ts";
import { registerHealthRoutes } from "./routes/health.ts";
import { openStore } from "../core/storage/store.ts";
import type { Store } from "../core/storage/store.ts";
import { storageErrorStatus } from "./routes/storage-routes.ts";
import { registerDataFolderRoutes, logProblems } from "./routes/data-folder.ts";
import { registerEnvironmentRoutes } from "./routes/environments.ts";
import { registerModuleRoutes } from "./routes/modules.ts";
import { registerModuleFileRoutes } from "./routes/module-files.ts";
import { registerWireRoutes } from "./routes/wires.ts";
import { registerAssemblyRoutes } from "./routes/assembly.ts";
import { registerLayoutRoutes } from "./routes/layout.ts";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const HOST = "127.0.0.1";

export type AppOptions = {
  dataDir: string;
  // 0 picks a free port (tests).
  port: number;
  uiDir?: string;
  pingMs?: number;
  log?: (line: string) => void;
  // Carry on with sessions left running (core recover()). Undefined: as the settings say (fresh data folder: on).
  // Tests and test instances pass false.
  resume?: boolean;
  // Registers the test-only fake provider as "fake" (./start --fake-provider); an object gives its answer script.
  fakeProvider?: boolean | { answer: FakeStep[] };
  // Where API keys and the Google sign-in's client secret may be read from; default the process environment.
  env?: Env;
  // Replaces the network for the real providers (tests); default the built-in fetch.
  providerFetch?: typeof fetch;
  // The port Google's sign-in listener uses (0: any free one; tests); default the one it prefers.
  geminiLoginPort?: number;
  // The wait before a session tries a call again after temporary trouble (tests); default 2, 4, 8 … 30 s.
  retryDelay?: (attempt: number) => number;
};

export type App = {
  dataDir: string;
  port: number;
  url: string;
  router: Router;
  // The data folder's storage (environments, modules, files, wires).
  store: Store;
  settings: SettingsKeeper;
  providers: ProviderSetup;
  sessions: Sessions;
  publish(event: LiveEvent): void;
  // Ends the live streams and open connections, stops listening and removes the running record.
  stop(): Promise<void>;
};

export async function startApp(options: AppOptions): Promise<App> {
  const log = options.log ?? ((line: string) => console.error(line));
  const dataDir = path.resolve(options.dataDir);
  const claim = claimDataFolder(dataDir, { log });

  let store: Store;
  try {
    store = await openStore(dataDir);
  } catch (error) {
    claim.release();
    throw error;
  }
  logProblems(store.problems(), log);

  const events = createEventStream({ log, pingMs: options.pingMs });
  let settings: SettingsKeeper;
  let providers: ProviderSetup;
  try {
    settings = await openSettings(dataDir);
    const fake = options.fakeProvider ? createTestOnlyProvider(options.fakeProvider === true ? undefined : options.fakeProvider.answer) : undefined;
    providers = createProviderSetup({
      dataDir, env: options.env ?? process.env, publish: events.publish, log, fetch: options.providerFetch, fake,
      geminiLoginPort: options.geminiLoginPort,
    });
    await providers.apply(settings.get());
    if (fake) log("the test-only fake provider is registered as \"fake\"");
  } catch (error) {
    events.close();
    claim.release();
    throw error;
  }
  const sessions = openSessions({
    store, providers: providers.registry, publish: events.publish,
    ...(options.retryDelay ? { retryDelay: options.retryDelay } : {}),
  });

  for (const problem of await sessions.warmth.load()) log(`cache warmth: ${problem}`);

  const router = createRouter({ log, statusOf: storageErrorStatus });
  const files = createStaticFiles(options.uiDir ?? path.join(REPO_ROOT, "ui"));
  const storage = { store, publish: events.publish };
  registerHealthRoutes(router, { dataDir });
  registerSettingsRoutes(router, { settings, providers, publish: events.publish });
  registerProviderRoutes(router, { providers, publish: events.publish });
  registerSessionRoutes(router, { sessions });
  registerDataFolderRoutes(router, { ...storage, log });
  registerEnvironmentRoutes(router, storage);
  registerModuleRoutes(router, storage);
  registerModuleFileRoutes(router, storage);
  registerWireRoutes(router, storage);
  registerAssemblyRoutes(router, { store, providers: providers.registry, warmth: sessions.warmth });
  registerLayoutRoutes(router, storage);

  let port = options.port;
  // Answers only to this computer's own addresses, so a web page elsewhere cannot reach the app
  // through a name that points here.
  const allowedHost = (host: string | undefined) => host === `${HOST}:${port}` || host === `localhost:${port}`;

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${HOST}`);
    try {
      if (!allowedHost(request.headers.host)) {
        throw new HttpError(403, `This app only answers at http://${HOST}:${port}`);
      }
      if (url.pathname === "/events" && request.method === "GET") return events.open(request, response, url);
      if (await router.handle(request, response, url)) return;
      if (await files.serve(request, response, url)) return;
      throw new HttpError(404, `Nothing at ${url.pathname}`);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      log(status >= 500 ? `${request.method} ${url.pathname} failed: ${error instanceof Error ? error.stack : message}` : `${request.method} ${url.pathname} answered ${status}: ${message}`);
      if (response.headersSent) response.destroy();
      else sendJson(response, status, { error: message });
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, HOST, () => { server.off("error", reject); resolve(); });
    });
  } catch (error) {
    await sessions.close();
    providers.close();
    events.close();
    claim.release();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE") throw new Error(`Port ${options.port} is already in use by another program`);
    throw error;
  }
  server.on("error", (error) => log(`server error: ${error.stack ?? error.message}`));
  port = (server.address() as AddressInfo).port;
  claim.setPort(port);

  const resume = options.resume ?? settings.get().resumeOnStart;
  if (resume) {
    // Runs after the server listens; sessions left running carry on (and may call their provider).
    sessions.recover().then(
      (report) => {
        log(`resume: ${report.resumed.length} session(s) carry on${report.resumed.length ? ` (${report.resumed.join(", ")})` : ""}, ${report.settled.length} set idle${report.settled.length ? ` (${report.settled.join(", ")})` : ""}`);
        for (const problem of report.problems) log(`resume: could not read ${problem.path}: ${problem.message}`);
      },
      (error: unknown) => log(`resume failed: ${error instanceof Error ? error.stack : String(error)}`),
    );
  } else {
    log("resume: off; sessions left running are not carried on");
  }

  let stopping: Promise<void> | null = null;
  function stop(): Promise<void> {
    stopping ??= (async () => {
      // The sessions end their turns first (they carry on at the next start), so their last events still go out.
      try {
        await sessions.close();
      } catch (error) {
        log(`closing the sessions failed: ${error instanceof Error ? error.stack : String(error)}`);
      }
      providers.close();
      await new Promise<void>((resolve) => {
        events.close();
        server.close(() => {
          claim.release();
          resolve();
        });
        server.closeAllConnections();
      });
    })();
    return stopping;
  }

  return { dataDir, port, url: `http://${HOST}:${port}`, router, store, settings, providers, sessions, publish: events.publish, stop };
}
