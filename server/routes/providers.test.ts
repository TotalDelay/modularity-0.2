// Providers through real HTTP on temp data folders. No real provider is reached (startTestApp's network fails every
// request, or a test hands in recorded answers) and no real sign-in file of this machine is read.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { call, readEvents, startTestApp, withoutTime } from "../testing.ts";
import { REPO_ROOT } from "../app.ts";

// The tests of the personal sign-in pieces are skipped in a build without them (the server's own handling of
// that build is tested in server/start-sessions.test.ts).
const personal = (provider: string) =>
  fs.existsSync(path.join(REPO_ROOT, "providers", provider, "signin-personal")) ? false : `this build has no providers/${provider}/signin-personal`;

type Status = { id: string; signIn: string; state: string; problem: string | null; apiKey: unknown; account?: unknown; loginFile?: unknown };

async function statuses(url: string): Promise<Record<string, Status>> {
  const answer = await call(url, "GET", "/providers");
  assert.equal(answer.status, 200);
  return Object.fromEntries(answer.body.providers.map((p: Status) => [p.id, p]));
}

const settle = (url: string, providers: unknown) => call(url, "PUT", "/settings", { providers });

test("providers: off, then the official sign-in with its problem in plain words, then ready", async (t) => {
  const app = await startTestApp(t);
  let all = await statuses(app.url);
  assert.deepEqual(Object.keys(all), ["claude", "gemini"]);
  assert.deepEqual(all.claude, {
    id: "claude", label: "Claude", signIn: "off", state: "off", problem: null, apiKey: { set: false, from: null }, loginFile: null,
  });
  assert.deepEqual(all.gemini, { id: "gemini", label: "Gemini", signIn: "off", state: "off", problem: null, apiKey: { set: false, from: null } });

  await settle(app.url, { claude: { signIn: "official" }, gemini: { signIn: "official" } });
  all = await statuses(app.url);
  assert.equal(all.claude!.state, "problem");
  assert.match(all.claude!.problem!, /No API key is set for Claude: save one here or set ANTHROPIC_API_KEY/);
  assert.equal(all.gemini!.state, "problem");
  assert.match(all.gemini!.problem!, /GEMINI_API_KEY/);

  await call(app.url, "PUT", "/providers/gemini/api-key", { apiKey: "test-gemini-key" });
  assert.equal((await statuses(app.url)).gemini!.state, "ready");
});

test("providers: Claude's personal sign-in: no login file set, a missing file, then ready", { skip: personal("claude") }, async (t) => {
  const app = await startTestApp(t);
  await settle(app.url, { claude: { signIn: "personal" } });
  let all = await statuses(app.url);
  assert.match(all.claude!.problem!, /No Claude Code login file is set/);

  // A made-up login file in the temp data folder, never this machine's own.
  const loginFile = path.join(app.dataDir, "made-up-claude-login.json");
  await settle(app.url, { claude: { loginFile } });
  assert.match((await statuses(app.url)).claude!.problem!, /There is no Claude Code login file at .*made-up-claude-login\.json/);
  fs.writeFileSync(loginFile, JSON.stringify({ claudeAiOauth: { accessToken: "made-up-token", expiresAt: Date.now() + 3_600_000 } }));
  all = await statuses(app.url);
  assert.deepEqual([all.claude!.state, all.claude!.loginFile], ["ready", loginFile]);
  assert.doesNotMatch(JSON.stringify(all), /made-up-token/);
});

test("providers: Gemini's personal sign-in: not signed in, then ready with the account", { skip: personal("gemini") }, async (t) => {
  const app = await startTestApp(t);
  await settle(app.url, { gemini: { signIn: "personal" } });
  let all = await statuses(app.url);
  assert.match(all.gemini!.problem!, /not signed in to Google .*start the Google sign-in/);
  fs.mkdirSync(path.join(app.dataDir, "secrets"), { recursive: true });
  fs.writeFileSync(path.join(app.dataDir, "secrets", "gemini-personal.json"), JSON.stringify({
    format: 1, accessToken: "a", refreshToken: "made-up-refresh", expiresAt: 0, clientId: "c", email: "someone@example.com",
  }));
  all = await statuses(app.url);
  assert.deepEqual([all.gemini!.state, all.gemini!.account], ["ready", "someone@example.com"]);
  assert.doesNotMatch(JSON.stringify(all), /made-up-refresh/);
});

test("providers: a key from the environment counts, and the fake is listed only with the flag", async (t) => {
  const app = await startTestApp(t, { env: { ANTHROPIC_API_KEY: "sk-from-env-made-up" }, fakeProvider: true });
  await settle(app.url, { claude: { signIn: "official" } });
  const all = await statuses(app.url);
  assert.deepEqual(Object.keys(all), ["claude", "gemini", "fake"]);
  assert.deepEqual([all.claude!.state, all.claude!.apiKey], ["ready", { set: true, from: "environment" }]);
  assert.deepEqual(all.fake, { id: "fake", label: "Fake (test only)", signIn: "built-in", state: "ready", problem: null, apiKey: null });
  assert.doesNotMatch(JSON.stringify(all), /sk-from-env/);
  assert.equal((await call(app.url, "GET", "/providers/nobody")).status, 404);
});

test("models: the fake's list, plain errors when off or unreachable, Claude's list through a recorded answer", async (t) => {
  const asked: string[] = [];
  const recorded: typeof fetch = async (input, init) => {
    asked.push(String(input));
    const headers = new Headers(init?.headers);
    if (headers.get("x-api-key") !== "sk-made-up") return new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), { status: 401 });
    return Response.json({ data: [{ id: "claude-made-up-1", display_name: "Made-up model" }], has_more: false });
  };
  const app = await startTestApp(t, { fakeProvider: true, providerFetch: recorded });

  const fake = await call(app.url, "GET", "/providers/fake/models");
  assert.deepEqual(fake.body.models.map((m: { id: string }) => m.id), ["fake-model"]);

  const off = await call(app.url, "GET", "/providers/claude/models");
  assert.equal(off.status, 409);
  assert.equal(off.body.error, "Claude is off; choose a sign-in for it in the settings first");

  await settle(app.url, { claude: { signIn: "official" } });
  const noKey = await call(app.url, "GET", "/providers/claude/models");
  assert.equal(noKey.status, 502);
  assert.match(noKey.body.error, /No Claude API key is set/);

  await call(app.url, "PUT", "/providers/claude/api-key", { apiKey: "sk-wrong" });
  const refused = await call(app.url, "GET", "/providers/claude/models");
  assert.equal(refused.status, 502);
  assert.match(refused.body.error, /Claude model list 401: invalid x-api-key/);
  assert.doesNotMatch(refused.body.error, /sk-wrong/);

  await call(app.url, "PUT", "/providers/claude/api-key", { apiKey: "sk-made-up" });
  const listed = await call(app.url, "GET", "/providers/claude/models");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.models.map((m: { id: string; label: string }) => [m.id, m.label]), [["claude-made-up-1", "Made-up model"]]);
  assert.equal(listed.body.problem, null);
  assert.ok(asked.every((address) => address.startsWith("https://api.anthropic.com/v1/models")));
  assert.ok(fs.existsSync(path.join(app.dataDir, "providers", "claude-models.json")));
});

test("Claude's route pieces: none when off or official", async (t) => {
  const app = await startTestApp(t);
  assert.deepEqual((await call(app.url, "GET", "/providers/claude/route-pieces?model=claude-x")).body, { signIn: "off", pieces: [] });
  assert.equal((await call(app.url, "GET", "/providers/claude/route-pieces")).status, 400);
  await settle(app.url, { claude: { signIn: "official" } });
  const noKey = await call(app.url, "GET", "/providers/claude/route-pieces?model=claude-x");
  assert.equal(noKey.status, 409);
  assert.match(noKey.body.error, /No Claude API key is set/);
  await call(app.url, "PUT", "/providers/claude/api-key", { apiKey: "sk-made-up" });
  assert.deepEqual((await call(app.url, "GET", "/providers/claude/route-pieces?model=claude-x")).body, { signIn: "official", pieces: [] });
});

test("Claude's route pieces: the personal route's billing block, labelled", { skip: personal("claude") }, async (t) => {
  const app = await startTestApp(t);
  const loginFile = path.join(app.dataDir, "made-up-login.json");
  await settle(app.url, { claude: { signIn: "personal", loginFile } });
  const missing = await call(app.url, "GET", "/providers/claude/route-pieces?model=claude-x");
  assert.equal(missing.status, 409);
  assert.match(missing.body.error, /No Claude Code login found at .*made-up-login\.json/);

  fs.writeFileSync(loginFile, JSON.stringify({ claudeAiOauth: { accessToken: "made-up", expiresAt: Date.now() + 3_600_000 } }));
  const answer = await call(app.url, "GET", "/providers/claude/route-pieces?model=claude-x");
  assert.equal(answer.status, 200);
  assert.equal(answer.body.signIn, "personal");
  assert.equal(answer.body.pieces.length, 1);
  assert.match(answer.body.pieces[0].text, /^x-anthropic-billing-header: cc_version=/);
  assert.deepEqual(answer.body.pieces[0].source, { id: "signin-personal", label: "Claude Code login (required by this sign-in route)" });
  assert.doesNotMatch(JSON.stringify(answer.body), /made-up"/);
});

test("Google's sign-in: a plain refusal without the client secret; with it an address to open, and cancel reports", { skip: personal("gemini") }, async (t) => {
  const without = await startTestApp(t);
  const refused = await call(without.url, "POST", "/providers/gemini/login");
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "The Google sign-in needs its client secret in the environment variable GEMINI_PERSONAL_CLIENT_SECRET, and it is not set for this app");
  assert.deepEqual((await call(without.url, "DELETE", "/providers/gemini/login")).body, { cancelled: false });

  const noId = await startTestApp(t, { env: { GEMINI_PERSONAL_CLIENT_SECRET: "made-up-client-secret" } });
  const refusedNoId = await call(noId.url, "POST", "/providers/gemini/login");
  assert.equal(refusedNoId.status, 409);
  assert.equal(refusedNoId.body.error, "The Google sign-in needs its client id in the environment variable GEMINI_PERSONAL_CLIENT_ID, and it is not set for this app");

  const app = await startTestApp(t, { env: { GEMINI_PERSONAL_CLIENT_SECRET: "made-up-client-secret", GEMINI_PERSONAL_CLIENT_ID: "made-up-client-id" } });
  const events = await readEvents(`${app.url}/events?type=provider.login`);
  t.after(() => events.close());
  const started = await call(app.url, "POST", "/providers/gemini/login");
  assert.equal(started.status, 200);
  assert.match(started.body.url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
  assert.equal(new URL(started.body.url).searchParams.get("client_id"), "made-up-client-id");
  assert.doesNotMatch(started.body.url, /made-up-client-secret/);
  assert.deepEqual((await call(app.url, "DELETE", "/providers/gemini/login")).body, { cancelled: true });
  assert.deepEqual(withoutTime(await events.next()), { type: "provider.login", provider: "gemini", ok: false, message: "the sign-in was cancelled" });
});
