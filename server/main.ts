// Starts the app: ./start [--data <folder>] [--port <n>] [--open] [--resume | --no-resume] [--fake-provider]
// Stops cleanly on SIGTERM, SIGINT (Ctrl+C) and SIGHUP (its terminal closed).
import path from "node:path";
import { parseArgs } from "node:util";
import { startApp, REPO_ROOT } from "./app.ts";
import type { App } from "./app.ts";
import { AlreadyRunningError } from "./instance.ts";
import { APP_NAME, APP_VERSION } from "./about.ts";
import { openPage } from "../os/open-page.ts";

const DEFAULT_PORT = 4300;
const USAGE = `Usage: ./start [--data <folder>] [--port <n>] [--open] [--resume | --no-resume] [--fake-provider]
  --data           the data folder (default: ../data beside the app's folder)
  --port           the port on this computer (default ${DEFAULT_PORT}; 0 picks a free one)
  --open           open the page in the browser once running
  --resume         carry on with sessions left running (default: as the settings say; a fresh data folder says yes)
  --no-resume      leave them (use this for test instances: carrying on spends tokens)
  --fake-provider  register the test-only fake provider "fake" (scripted answers, no tokens)`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

let args;
try {
  args = parseArgs({
    options: {
      data: { type: "string" },
      port: { type: "string" },
      open: { type: "boolean", default: false },
      resume: { type: "boolean" },
      "fake-provider": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowNegative: true,
  }).values;
} catch (error) {
  fail(`${(error as Error).message}\n${USAGE}`);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const port = args.port === undefined ? DEFAULT_PORT : Number(args.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`--port must be a whole number from 0 to 65535, not "${args.port}"`);
const dataDir = path.resolve(args.data ?? path.join(REPO_ROOT, "..", "data"));

let app: App;
try {
  app = await startApp({ dataDir, port, resume: args.resume, fakeProvider: args["fake-provider"] });
} catch (error) {
  if (error instanceof AlreadyRunningError) fail(`Not starting: ${error.message}`);
  fail(`Could not start: ${error instanceof Error ? error.message : String(error)}`);
}
console.log(`${APP_NAME} ${APP_VERSION} is running at ${app.url} (data folder ${app.dataDir})`);

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.once(signal, () => {
    console.log(`Stopping (${signal})`);
    const giveUp = setTimeout(() => fail("Did not stop within 5 seconds; leaving now"), 5000);
    giveUp.unref();
    app.stop().then(
      () => { console.log("Stopped"); },
      (error: unknown) => fail(`Stopping failed: ${error instanceof Error ? error.stack : String(error)}`),
    );
  });
}

if (args.open) {
  openPage(app.url).catch((error: unknown) => console.error(error instanceof Error ? error.message : String(error)));
}
