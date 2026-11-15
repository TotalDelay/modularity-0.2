// Uses only made-up login files in temp folders; never the machine's real login.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { baseVersion, claudeHomeFor, createPersonalSignIn, refreshEnvironment } from "./personal.ts";
import { createClaudeProvider } from "../claude.ts";
import { collect, plainRequest, testFetch } from "../testing.ts";

const now = 1_800_000_000_000;
const made: string[] = [];
after(() => Promise.all(made.map((folder) => fs.rm(folder, { recursive: true, force: true }))));

/** A made-up login file in a temp folder, at `<temp>/<name>` (by default where Claude Code keeps it). */
async function loginFile(accessToken: string, expiresAt: number, name = ".claude/.credentials.json"): Promise<string> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "claude-personal-"));
  made.push(folder);
  const file = path.join(folder, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeLogin(file, accessToken, expiresAt);
  return file;
}

function writeLogin(file: string, accessToken: string, expiresAt: number): Promise<void> {
  return fs.writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: "made-up-refresh", expiresAt } }));
}

const noRefresh = () => Promise.reject(new Error("refresh must not run in this test"));

test("sends with the login's token, the route's headers and its billing block before the pieces", async () => {
  const file = await loginFile("made-up-token", now + 3_600_000);
  const { fetch, seen } = testFetch([{ status: 500, body: "{}" }]);
  const signIn = createPersonalSignIn({ loginFile: file, refreshLogin: noRefresh, now: () => now });
  await collect(createClaudeProvider({ signIn, fetch }).send(plainRequest(), new AbortController().signal));
  const sent = seen[0]!;
  assert.equal(sent.url, "https://api.anthropic.com/v1/messages?beta=true");
  assert.equal(sent.headers.authorization, "Bearer made-up-token");
  assert.equal(sent.headers["user-agent"], `claude-cli/${baseVersion} (external, sdk-cli)`);
  assert.match(sent.headers["anthropic-beta"] ?? "", /^claude-code-20250219,oauth-2025-04-20,/);
  assert.deepEqual((sent.body as { system: unknown }).system, [
    { type: "text", text: `x-anthropic-billing-header: cc_version=${baseVersion}.52c; cc_entrypoint=sdk-cli;` },
    { type: "text", text: "Piece one" },
    { type: "text", text: "Piece two" },
  ]);
  assert.equal((sent.body as { metadata?: unknown }).metadata, undefined, "no device id is sent");
});

test("a model that needs a newer version gets it from the start", async () => {
  const signIn = createPersonalSignIn({ loginFile: await loginFile("t", now + 3_600_000), refreshLogin: noRefresh, now: () => now });
  const route = await signIn.prepare({ kind: "messages", model: "claude-opus-5-5" });
  assert.equal(route.headers["user-agent"], "claude-cli/2.1.280 (external, sdk-cli)");
});

test("when Claude names a newer version, it is learned and the call is made once more", async () => {
  const file = await loginFile("t", now + 3_600_000);
  const tooOld = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "claude_code_version_too_old: needs version 2.1.300 or newer" } });
  const { fetch, seen } = testFetch([{ status: 400, body: tooOld }, { status: 500, body: "{}" }]);
  const signIn = createPersonalSignIn({ loginFile: file, refreshLogin: noRefresh, now: () => now });
  await collect(createClaudeProvider({ signIn, fetch }).send(plainRequest({ model: "claude-next-7" }), new AbortController().signal));
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.headers["user-agent"], "claude-cli/2.1.300 (external, sdk-cli)");
  assert.match(JSON.stringify((seen[1]!.body as { system: unknown }).system), /cc_version=2\.1\.300\.52c/);
  assert.equal(signIn.learnFromRefusal?.({ kind: "messages", model: "claude-next-7" }, 400, tooOld), false, "the same version is not learned twice");
});

test("a token about to run out is refreshed once for requests made at the same time", async () => {
  const file = await loginFile("old-token", now + 30_000);
  let refreshes = 0;
  const refreshLogin = async (_claudeHome: string) => {
    refreshes++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeLogin(file, "new-token", now + 3_600_000);
  };
  const signIn = createPersonalSignIn({ loginFile: file, refreshLogin, now: () => now });
  const routes = await Promise.all([signIn.prepare({ kind: "models" }), signIn.prepare({ kind: "messages", model: "m" })]);
  assert.equal(refreshes, 1);
  assert.deepEqual(routes.map((r) => r.headers.authorization), ["Bearer new-token", "Bearer new-token"]);
});

test("a login that could not be refreshed, or is missing, is an error", async () => {
  const expired = await loginFile("old-token", now - 1);
  const stale = createPersonalSignIn({ loginFile: expired, refreshLogin: () => Promise.resolve(), now: () => now });
  await assert.rejects(stale.prepare({ kind: "models" }), (error: Error) => {
    assert.ok(error.message.includes(expired), "the error names the file");
    assert.match(error.message, /has run out/);
    assert.ok(error.message.includes(`sign in with Claude Code for that account (run claude with HOME=${path.dirname(path.dirname(expired))})`));
    return true;
  });
  const failing = createPersonalSignIn({ loginFile: expired, refreshLogin: () => Promise.reject(new Error("Could not run Claude Code")), now: () => now });
  await assert.rejects(failing.prepare({ kind: "models" }), /Could not run Claude Code/);
  const missing = createPersonalSignIn({ loginFile: path.join(os.tmpdir(), "no-such-folder-xyz", "c.json"), refreshLogin: noRefresh });
  await assert.rejects(missing.prepare({ kind: "models" }), /No Claude Code login found/);
});

test("the refresh runs Claude Code with HOME set to the folder that holds the login's .claude folder", async () => {
  const file = await loginFile("old-token", now + 30_000);
  const homes: string[] = [];
  const refreshLogin = async (claudeHome: string) => {
    homes.push(claudeHome);
    await writeLogin(file, "new-token", now + 3_600_000);
  };
  const signIn = createPersonalSignIn({ loginFile: file, refreshLogin, now: () => now });
  const route = await signIn.prepare({ kind: "models" });
  assert.deepEqual(homes, [path.dirname(path.dirname(file))]);
  assert.equal(route.headers.authorization, "Bearer new-token");
});

test("the refresh environment is the app's own with HOME and TERM set", () => {
  const env = refreshEnvironment("/made/up/home", { HOME: "/other", TERM: "xterm", PATH: "/bin", LANG: "C" });
  assert.deepEqual(env, { HOME: "/made/up/home", TERM: "dumb", PATH: "/bin", LANG: "C" });
});

test("only a path ending in .claude/.credentials.json gives a HOME", () => {
  assert.equal(claudeHomeFor("/a/b/.claude/.credentials.json"), "/a/b");
  assert.equal(claudeHomeFor("/a/b/credentials.json"), null);
  assert.equal(claudeHomeFor("/a/b/.claude/credentials.json"), null);
  assert.equal(claudeHomeFor("/a/claude/.credentials.json"), null);
});

test("a login file named otherwise is used while fresh, and says why it cannot be refreshed", async () => {
  const fresh = await loginFile("fresh-token", now + 3_600_000, "logins/one.json");
  const route = await createPersonalSignIn({ loginFile: fresh, refreshLogin: noRefresh, now: () => now }).prepare({ kind: "models" });
  assert.equal(route.headers.authorization, "Bearer fresh-token");
  const old = await loginFile("old-token", now + 30_000, "logins/one.json");
  const signIn = createPersonalSignIn({ loginFile: old, refreshLogin: noRefresh, now: () => now });
  await assert.rejects(
    signIn.prepare({ kind: "models" }),
    (error: Error) => error.message.includes(`Claude Code can only refresh a login file named .claude/.credentials.json; this one is ${old}`),
  );
});
