// The instance's settings through real HTTP on temp data folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { call, readEvents, startTestApp, withoutTime } from "../testing.ts";
import { SETTINGS_FILE } from "../settings.ts";

const DEFAULTS = {
  providers: { claude: { signIn: "off", loginFile: null }, gemini: { signIn: "off" } },
  resumeOnStart: true,
};

test("settings: a fresh data folder starts with both providers off and resume on, and the file is written", async (t) => {
  const app = await startTestApp(t);
  assert.deepEqual((await call(app.url, "GET", "/settings")).body, { settings: DEFAULTS });
  const onDisk = JSON.parse(fs.readFileSync(path.join(app.dataDir, SETTINGS_FILE), "utf8"));
  assert.deepEqual(onDisk, { format: 1, ...DEFAULTS });
  assert.equal(Object.keys(onDisk)[0], "format");
});

test("settings: a change is checked, saved atomically, published, and read again at the next start", async (t) => {
  const app = await startTestApp(t);
  const events = await readEvents(`${app.url}/events?type=settings.changed,providers.changed`);
  t.after(() => events.close());

  const loginFile = path.join(app.dataDir, "claude-login.json");
  const changed = await call(app.url, "PUT", "/settings", {
    providers: { claude: { signIn: "personal", loginFile }, gemini: { signIn: "official" } }, resumeOnStart: false,
  });
  assert.equal(changed.status, 200);
  const expected = { providers: { claude: { signIn: "personal", loginFile }, gemini: { signIn: "official" } }, resumeOnStart: false };
  assert.deepEqual(changed.body, { settings: expected });
  assert.deepEqual(withoutTime(await events.next()), { type: "settings.changed", settings: expected });
  assert.deepEqual(withoutTime(await events.next()), { type: "providers.changed" });

  // A part alone changes only that part.
  const part = await call(app.url, "PUT", "/settings", { providers: { claude: { signIn: "official" } } });
  assert.equal(part.body.settings.providers.claude.loginFile, loginFile);
  assert.equal(part.body.settings.providers.gemini.signIn, "official");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app.dataDir, SETTINGS_FILE), "utf8")), { format: 1, ...part.body.settings });
  assert.deepEqual(fs.readdirSync(app.dataDir).filter((name) => name.includes("settings") && name !== SETTINGS_FILE), []);

  for (const [bad, message] of [
    [{ providers: { claude: { signIn: "maybe" } } }, /must be "official", "personal" or "off"/],
    [{ providers: { claude: { loginFile: "relative/login.json" } } }, /full path/],
    [{ providers: { claude: { apiKey: "sk-nope" } } }, /no setting "apiKey"/],
    [{ providers: { other: {} } }, /no setting "other"/],
    [{ resumeOnStart: "yes" }, /true or false/],
  ] as const) {
    const answer = await call(app.url, "PUT", "/settings", bad);
    assert.equal(answer.status, 400, JSON.stringify(bad));
    assert.match(answer.body.error, message);
  }
  assert.deepEqual((await call(app.url, "GET", "/settings")).body.settings, part.body.settings);
});

test("settings: the next start reads the saved file; a newer format or broken file stops the start", async (t) => {
  const saved = { format: 1, providers: { claude: { signIn: "official", loginFile: null }, gemini: { signIn: "off" } }, resumeOnStart: false };
  const app = await startTestApp(t, { prepare: (dir) => fs.writeFileSync(path.join(dir, SETTINGS_FILE), JSON.stringify(saved)) });
  const { format: _format, ...settings } = saved;
  assert.deepEqual((await call(app.url, "GET", "/settings")).body.settings, settings);

  await assert.rejects(
    startTestApp(t, { prepare: (dir) => fs.writeFileSync(path.join(dir, SETTINGS_FILE), JSON.stringify({ ...saved, format: 2 })) }),
    /newer/,
  );
  await assert.rejects(
    startTestApp(t, { prepare: (dir) => fs.writeFileSync(path.join(dir, SETTINGS_FILE), JSON.stringify({ format: 1, providers: { claude: { signIn: 3 } } })) }),
    /settings file .* is not valid/,
  );
});

test("an API key is saved in the data folder's secrets; no route ever gives it back", async (t) => {
  const app = await startTestApp(t);
  const secret = "sk-ant-test-0123456789-not-a-real-key";
  await call(app.url, "PUT", "/settings", { providers: { claude: { signIn: "official" }, gemini: { signIn: "official" } } });

  assert.deepEqual((await call(app.url, "PUT", "/providers/claude/api-key", { apiKey: secret })).body, { apiKeySet: true });
  assert.deepEqual((await call(app.url, "PUT", "/providers/gemini/api-key", { apiKey: `${secret}-g` })).body, { apiKeySet: true });
  assert.equal((await call(app.url, "PUT", "/providers/claude/api-key", { apiKey: "  " })).status, 400);
  assert.equal((await call(app.url, "PUT", "/providers/fake/api-key", { apiKey: "x" })).status, 404);

  const claudeFile = path.join(app.dataDir, "secrets", "claude-api-key.json");
  assert.equal(JSON.parse(fs.readFileSync(claudeFile, "utf8")).apiKey, secret);
  assert.equal(fs.statSync(claudeFile).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(path.join(app.dataDir, SETTINGS_FILE), "utf8"), /sk-ant/);

  const answers = [
    await call(app.url, "GET", "/settings"),
    await call(app.url, "GET", "/providers"),
    await call(app.url, "GET", "/providers/claude"),
    await call(app.url, "GET", "/providers/gemini"),
    await call(app.url, "GET", "/providers/claude/models"),
    await call(app.url, "GET", "/providers/gemini/models"),
    await call(app.url, "GET", "/providers/claude/route-pieces?model=claude-test"),
  ];
  for (const answer of answers) assert.doesNotMatch(JSON.stringify(answer.body), /sk-ant/);
  const claude = answers[2]!.body.provider;
  assert.deepEqual([claude.state, claude.apiKey], ["ready", { set: true, from: "data folder" }]);
});
