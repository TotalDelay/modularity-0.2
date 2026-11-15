// A test instance of the app for the browser walks: its own data folder, a free port, started with
// --no-resume --fake-provider and a clean environment (no API keys or sign-in secrets of this machine,
// a home folder inside the temp folder), its output in a log file. Not page code: it runs in node.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sleep } from "./browser.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

export type TestInstance = {
  /** Starts it on a free port; gives its address. */
  start(): Promise<string>;
  /** Starts it again on the same port and data (after stop). */
  restart(): Promise<string>;
  stop(): Promise<void>;
  call<T = Record<string, any>>(method: string, address: string, body?: unknown): Promise<T>;
  /** Leaves it running after this script ends; gives its pid. */
  keepRunning(): number | undefined;
};

export function createTestInstance(options: { dataDir: string; home: string; logFile: string }): TestInstance {
  let child: ChildProcess | null = null;
  let port = 0;
  let url = "";

  async function run(): Promise<string> {
    const log = fs.openSync(options.logFile, "a");
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: options.home, LANG: "C.UTF-8" };
    const started = spawn(process.execPath, [path.join(REPO, "server/main.ts"), "--data", options.dataDir, "--port", String(port), "--no-resume", "--fake-provider"],
      { stdio: ["ignore", log, log], detached: true, env });
    fs.closeSync(log);
    child = started;
    url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (started.exitCode !== null) throw new Error(`The test instance ended (${started.exitCode}): ${fs.readFileSync(options.logFile, "utf8")}`);
      if (await fetch(`${url}/health`).then((response) => response.ok, () => false)) return url;
      if (Date.now() > deadline) throw new Error(`The test instance did not start: ${fs.readFileSync(options.logFile, "utf8")}`);
      await sleep(100);
    }
  }

  return {
    async start() {
      port = await freePort();
      return await run();
    },
    restart: run,
    async stop() {
      const running = child;
      if (!running || running.exitCode !== null) return;
      const ended = new Promise<void>((resolve) => running.once("exit", () => resolve()));
      running.kill("SIGTERM");
      await ended;
    },
    async call<T>(method: string, address: string, body?: unknown): Promise<T> {
      const response = await fetch(url + address, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      const data = await response.json();
      if (!response.ok) throw new Error(`${method} ${address}: ${response.status} ${JSON.stringify(data)}`);
      return data as T;
    },
    keepRunning() {
      child?.unref();
      return child?.pid;
    },
  };
}
