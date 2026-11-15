import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { apiKeyFile, createOfficialSignIn, saveApiKey } from "./official.ts";
import { createClaudeProvider } from "../claude.ts";
import { collect, plainRequest, testFetch } from "../testing.ts";

const made: string[] = [];
after(() => Promise.all(made.map((folder) => fs.rm(folder, { recursive: true, force: true }))));

async function tempFolder(): Promise<string> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "claude-official-"));
  made.push(folder);
  return folder;
}

test("the key comes from the data folder's file first, then the environment variable", async () => {
  const data = await tempFolder();
  const signIn = createOfficialSignIn({ dataFolder: data, env: { ANTHROPIC_API_KEY: "key-from-env" } });
  assert.equal((await signIn.prepare({ kind: "models" })).headers["x-api-key"], "key-from-env");
  await saveApiKey(data, " key-from-file ");
  const route = await signIn.prepare({ kind: "messages", model: "claude-test-1" });
  assert.deepEqual(route.headers, { "x-api-key": "key-from-file" });
  assert.deepEqual(route.routeBlocks, [], "the official route adds nothing to what the model receives");
  assert.deepEqual(route.query, {});
  const saved = JSON.parse(await fs.readFile(path.join(data, apiKeyFile), "utf8"));
  assert.deepEqual(saved, { format: 1, apiKey: "key-from-file" });
  assert.equal((await fs.stat(path.join(data, apiKeyFile))).mode & 0o777, 0o600);
});

test("no key anywhere is an error naming where it looked", async () => {
  const signIn = createOfficialSignIn({ dataFolder: await tempFolder(), env: {} });
  await assert.rejects(signIn.prepare({ kind: "models" }), /No Claude API key is set \(looked in secrets\/claude-api-key.json in the data folder or ANTHROPIC_API_KEY\)/);
});

test("a broken key file is an error, not a silent fall back to the variable", async () => {
  const data = await tempFolder();
  await fs.mkdir(path.join(data, "secrets"));
  await fs.writeFile(path.join(data, apiKeyFile), "{ not json");
  const signIn = createOfficialSignIn({ dataFolder: data, env: { ANTHROPIC_API_KEY: "key-from-env" } });
  await assert.rejects(signIn.prepare({ kind: "models" }), /is not valid JSON/);
  await fs.writeFile(path.join(data, apiKeyFile), JSON.stringify({ format: 9, apiKey: "x" }));
  await assert.rejects(signIn.prepare({ kind: "models" }), /has format 9, expected 1/);
});

test("the provider sends with the key and adds no blocks of its own", async () => {
  const { fetch, seen } = testFetch([{ status: 500, body: "{}" }]);
  const claude = createClaudeProvider({ signIn: createOfficialSignIn({ env: { ANTHROPIC_API_KEY: "made-up-key" } }), fetch });
  await collect(claude.send(plainRequest(), new AbortController().signal));
  assert.equal(seen[0]!.headers["x-api-key"], "made-up-key");
  assert.equal(seen[0]!.url, "https://api.anthropic.com/v1/messages");
  assert.match(seen[0]!.headers["anthropic-beta"] ?? "", /extended-cache-ttl/);
  assert.deepEqual((seen[0]!.body as { system: unknown }).system, [
    { type: "text", text: "Piece one" },
    { type: "text", text: "Piece two" },
  ]);
});
