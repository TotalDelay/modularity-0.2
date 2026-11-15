// The whole server: in one process through startApp, and as a real process through ./start.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { startApp, REPO_ROOT } from "./app.ts";
import { RECORD_FILE } from "./instance.ts";
import { APP_VERSION } from "./about.ts";
import { readEvents, waitUntil } from "./testing.ts";

function tempData(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Started = { child: ChildProcess; url: string; output: () => string; exited: Promise<number | null> };

// Runs ./start and waits for its "is running at" line.
async function runStart(args: string[]): Promise<Started> {
  const child = spawn(path.join(REPO_ROOT, "start"), args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  let gone = false;
  exited.then(() => { gone = true; });
  await waitUntil(() => /is running at http:\/\/127\.0\.0\.1:\d+/.test(output) || gone, 10_000, "the app to start");
  const found = /is running at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
  if (!found) throw new Error(`The app did not start:\n${output}`);
  return { child, url: found[1]!, output: () => output, exited };
}

function getWithHost(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { headers: { host } }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    request.on("error", reject);
    request.end();
  });
}

test("health, the page and live events in one process; stop ends streams and removes the record", async (t) => {
  const dataDir = tempData(t);
  const app = await startApp({ dataDir, port: 0, log: () => {} });
  t.after(() => app.stop());

  const health = await (await fetch(`${app.url}/health`)).json();
  assert.deepEqual(health, { app: "Modularity", version: APP_VERSION, dataFolder: dataDir });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, RECORD_FILE), "utf8")).port, app.port);

  const page = await fetch(`${app.url}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<!doctype html>/i);

  const missing = await fetch(`${app.url}/no/such/thing`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "Nothing at /no/such/thing" });

  assert.equal(await getWithHost(`${app.url}/health`, "elsewhere.example"), 403, "a foreign host name is refused");
  assert.equal(await getWithHost(`${app.url}/health`, `localhost:${app.port}`), 200);

  app.router.add("GET", "/boom", () => { throw new Error("broken on purpose"); });
  const boom = await fetch(`${app.url}/boom`);
  assert.equal(boom.status, 500);
  assert.deepEqual(await boom.json(), { error: "broken on purpose" });

  const reader = await readEvents(`${app.url}/events`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  app.publish({ type: "test.hello", n: 1, at: 7 });
  assert.deepEqual(await reader.next((e) => e.type !== "ping"), { type: "test.hello", n: 1, at: 7 });

  await app.stop();
  await reader.ended;
  assert.equal(fs.existsSync(path.join(dataDir, RECORD_FILE)), false);
  await assert.rejects(fetch(`${app.url}/health`), "nothing listens any more");
});

test("a port in use is reported and the data folder is not left claimed", async (t) => {
  const first = await startApp({ dataDir: tempData(t), port: 0, log: () => {} });
  t.after(() => first.stop());
  const dataDir = tempData(t);
  await assert.rejects(startApp({ dataDir, port: first.port, log: () => {} }), /Port \d+ is already in use/);
  assert.equal(fs.existsSync(path.join(dataDir, RECORD_FILE)), false);
});

test("./start refuses a second instance on the same data folder, and stops cleanly on SIGTERM", async (t) => {
  const dataDir = tempData(t);
  const app = await runStart(["--data", dataDir, "--port", "0"]);
  t.after(() => { app.child.kill("SIGKILL"); });

  const health = await (await fetch(`${app.url}/health`)).json();
  assert.equal(health.dataFolder, dataDir);

  const second = spawn(path.join(REPO_ROOT, "start"), ["--data", dataDir, "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
  let secondOutput = "";
  second.stderr!.on("data", (chunk) => { secondOutput += chunk; });
  const secondCode = await new Promise((resolve) => second.on("exit", resolve));
  assert.equal(secondCode, 1);
  assert.match(secondOutput, new RegExp(`Not starting: The app is already running on the data folder .* \\(process ${app.child.pid}, port \\d+\\)`));

  const reader = await readEvents(`${app.url}/events`);
  app.child.kill("SIGTERM");
  assert.equal(await app.exited, 0);
  await reader.ended;
  assert.match(app.output(), /Stopping \(SIGTERM\)\nStopped/);
  assert.equal(fs.existsSync(path.join(dataDir, RECORD_FILE)), false, "the running record is removed");
});

test("./start stops cleanly on SIGINT and starts again over a record left by a killed run", async (t) => {
  const dataDir = tempData(t);
  const killed = await runStart(["--data", dataDir, "--port", "0"]);
  killed.child.kill("SIGKILL");
  await killed.exited;
  assert.equal(fs.existsSync(path.join(dataDir, RECORD_FILE)), true, "a killed run leaves its record behind");

  const app = await runStart(["--data", dataDir, "--port", "0"]);
  t.after(() => { app.child.kill("SIGKILL"); });
  assert.match(app.output(), /Replacing a record left behind/);
  app.child.kill("SIGINT");
  assert.equal(await app.exited, 0);
  assert.equal(fs.existsSync(path.join(dataDir, RECORD_FILE)), false);
});

test("./start stops cleanly on SIGHUP", async (t) => {
  const dataDir = tempData(t);
  const app = await runStart(["--data", dataDir, "--port", "0"]);
  t.after(() => { app.child.kill("SIGKILL"); });
  app.child.kill("SIGHUP");
  assert.equal(await app.exited, 0);
  assert.equal(fs.existsSync(path.join(dataDir, RECORD_FILE)), false);
});

test("./start explains bad arguments", async () => {
  const child = spawn(path.join(REPO_ROOT, "start"), ["--port", "abc"], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stderr!.on("data", (chunk) => { output += chunk; });
  const code = await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(code, 1);
  assert.match(output, /--port must be a whole number/);
});
