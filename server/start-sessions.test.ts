// Sessions across a stop and a start (close before the server stops, resume when asked), and a build without
// the personal sign-in pieces (a copy of the code without both signin-personal/ folders starts and serves).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { startApp, REPO_ROOT } from "./app.ts";
import type { AppOptions } from "./app.ts";
import { call, makeChatSetup, noNetwork, readEvents, waitUntil } from "./testing.ts";
import { SETTINGS_FILE } from "./settings.ts";
import type { FakeStep } from "../providers/fake/fake.ts";

const SLOW: FakeStep[] = [{ type: "text", text: "Working" }, { type: "wait", ms: 20_000 }];
const QUICK: FakeStep[] = [{ type: "text", text: "Done now." }];

function tempFolder(t: { after(fn: () => void): void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(dataDir: string, more: Partial<AppOptions>, lines: string[]) {
  return startApp({ dataDir, port: 0, env: {}, providerFetch: noNetwork, log: (line) => lines.push(line), ...more });
}

// Leaves a session cut off in state "running" in dataDir (its app stopped while the answer streamed).
async function leaveRunning(dataDir: string): Promise<string> {
  const lines: string[] = [];
  const app = await start(dataDir, { resume: false, fakeProvider: { answer: SLOW } }, lines);
  const setup = await makeChatSetup(app.url);
  const id = (await call(app.url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent })).body.session.id as string;
  const events = await readEvents(`${app.url}/events?session=${id}`);
  await call(app.url, "POST", `/sessions/${id}/messages`, { text: "first" });
  await events.next((e) => e.type === "text.chunk");
  await app.stop();
  // close() ran before the server stopped: the cut call's end still reached the open stream.
  assert.deepEqual((await events.next((e) => e.type === "call.ended")).outcome, { kind: "cut", why: "shutdown" });
  await events.ended;
  const record = JSON.parse(fs.readFileSync(path.join(dataDir, "sessions", id, "session.json"), "utf8"));
  assert.equal(record.state, "running");
  const callFile = JSON.parse(fs.readFileSync(path.join(dataDir, "sessions", id, "calls", "0001.json"), "utf8"));
  assert.deepEqual(callFile.outcome, { kind: "cut", why: "shutdown" });
  return id;
}

test("stop closes the sessions first; an explicit resume off leaves them, the settings' resume carries them on", async (t) => {
  const dataDir = tempFolder(t, "app-resume-");
  const id = await leaveRunning(dataDir);

  const offLines: string[] = [];
  const off = await start(dataDir, { resume: false, fakeProvider: { answer: QUICK } }, offLines);
  assert.ok(offLines.includes("resume: off; sessions left running are not carried on"));
  assert.equal((await call(off.url, "GET", `/sessions/${id}`)).body.session.state, "running");
  await off.stop();

  // No resume option: the settings decide, and a fresh data folder's settings say yes.
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, SETTINGS_FILE), "utf8")).resumeOnStart, true);
  const onLines: string[] = [];
  const on = await start(dataDir, { fakeProvider: { answer: QUICK } }, onLines);
  t.after(() => on.stop());
  await waitUntil(() => onLines.some((line) => line.startsWith("resume:")), 3000, "the resume line");
  assert.ok(onLines.includes(`resume: 1 session(s) carry on (${id}), 0 set idle`), onLines.join("\n"));
  await on.sessions.whenIdle(id);
  const loaded = (await call(on.url, "GET", `/sessions/${id}`)).body;
  assert.equal(loaded.session.state, "idle");
  assert.deepEqual(loaded.messages.at(-1), { role: "assistant", content: [{ type: "text", text: "Done now." }] });
});

test("the settings can turn resume off for an instance started without the option", async (t) => {
  const dataDir = tempFolder(t, "app-resume-");
  const id = await leaveRunning(dataDir);
  const settings = JSON.parse(fs.readFileSync(path.join(dataDir, SETTINGS_FILE), "utf8"));
  fs.writeFileSync(path.join(dataDir, SETTINGS_FILE), JSON.stringify({ ...settings, resumeOnStart: false }));
  const lines: string[] = [];
  const app = await start(dataDir, { fakeProvider: { answer: QUICK } }, lines);
  t.after(() => app.stop());
  assert.ok(lines.includes("resume: off; sessions left running are not carried on"));
  assert.equal((await call(app.url, "GET", `/sessions/${id}`)).body.session.state, "running");
});

// A copy of the code without providers/claude/signin-personal and providers/gemini/signin-personal.
function copyWithoutPersonal(t: { after(fn: () => void): void }): string {
  const copy = tempFolder(t, "app-no-personal-");
  fs.cpSync(REPO_ROOT, copy, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(REPO_ROOT, source);
      return relative !== ".git" && path.basename(source) !== "signin-personal";
    },
  });
  assert.ok(!fs.existsSync(path.join(copy, "providers", "claude", "signin-personal")));
  assert.ok(!fs.existsSync(path.join(copy, "providers", "gemini", "signin-personal")));
  assert.ok(fs.existsSync(path.join(copy, "providers", "claude", "signin-official", "official.ts")));
  return copy;
}

function run(command: string, args: string[], cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    // Without NODE_TEST_CONTEXT, so the inner node --test runs its files instead of taking itself for a nested run.
    const { NODE_TEST_CONTEXT: _inner, ...env } = process.env;
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

test("without both signin-personal folders the server starts, serves a chat and says plainly what is missing", async (t) => {
  const copy = copyWithoutPersonal(t);
  const dataDir = tempFolder(t, "app-no-personal-data-");
  const child = spawn(path.join(copy, "start"), ["--data", dataDir, "--port", "0", "--no-resume", "--fake-provider"], {
    stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: dataDir, GEMINI_PERSONAL_CLIENT_SECRET: "made-up" },
  });
  let output = "";
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  t.after(async () => { child.kill("SIGTERM"); await exited; });
  await waitUntil(() => /is running at http:\/\/127\.0\.0\.1:\d+/.test(output) || child.exitCode !== null, 10_000, "the copy to start");
  const url = /is running at (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
  assert.ok(url, output);

  await call(url, "PUT", "/settings", { providers: { claude: { signIn: "personal", loginFile: path.join(dataDir, "none.json") }, gemini: { signIn: "personal" } } });
  const providers = (await call(url, "GET", "/providers")).body.providers;
  assert.deepEqual(providers.map((p: { id: string; state: string; problem: string | null }) => [p.id, p.state, p.problem]), [
    ["claude", "problem", "this build has no personal sign-in for Claude"],
    ["gemini", "problem", "this build has no personal sign-in for Gemini"],
    ["fake", "ready", null],
  ]);
  const login = await call(url, "POST", "/providers/gemini/login");
  assert.deepEqual([login.status, login.body.error], [409, "The Google sign-in cannot start: this build has no personal sign-in for Gemini"]);
  assert.equal((await call(url, "GET", "/providers/claude/models")).body.error, "Claude cannot be used: this build has no personal sign-in for Claude");
  await call(url, "PUT", "/settings", { providers: { claude: { signIn: "official" } } });
  assert.match((await call(url, "GET", "/providers/claude")).body.provider.problem, /No API key is set for Claude/);

  const setup = await makeChatSetup(url);
  const id = (await call(url, "POST", "/sessions", { environmentId: setup.environment, agentModuleId: setup.agent })).body.session.id;
  const events = await readEvents(`${url}/events?session=${id}`);
  t.after(() => events.close());
  await call(url, "POST", `/sessions/${id}/messages`, { text: "Hi" });
  await events.next((e) => e.type === "session.changed" && (e.summary as { state: string }).state === "idle" && (e.summary as { messageCount: number }).messageCount === 2, 5000);
  const messages = (await call(url, "GET", `/sessions/${id}`)).body.messages;
  assert.match(messages[1].content[0].text, /fake provider/);
});

test("the copy without signin-personal passes the server's session and settings tests", async (t) => {
  const copy = copyWithoutPersonal(t);
  const result = await run(process.execPath, ["--test", "server/routes/sessions.test.ts", "server/routes/settings.test.ts"], copy);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /ℹ pass [1-9]/);
  assert.match(result.output, /ℹ fail 0/);
});
