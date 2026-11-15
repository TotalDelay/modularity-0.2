import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { apiKeyFile, createOfficialSignIn, officialThinking, saveApiKey } from "./official.ts";
import { createGeminiProvider } from "../gemini.ts";
import { collect, jsonResponse, scriptedFetch, sseResponse } from "../testing.ts";

async function withFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "gemini-official-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

const noEnv = {};
/** A folder that does not exist, so no key file is found in it. */
const nowhere = join(tmpdir(), `gemini-none-${randomUUID()}`);
const ask = { model: "gemini-3-pro", effort: "medium", body: { contents: [], generationConfig: { thinkingConfig: { includeThoughts: true } } }, signal: new AbortController().signal };

test("the key comes from the data folder first, then the environment", async () => {
  await withFolder(async (folder) => {
    const fromEnv = createOfficialSignIn({ dataFolder: folder, env: { GEMINI_API_KEY: "env-key" }, fetch: scriptedFetch([]) });
    assert.equal((await fromEnv.prepare(ask)).headers["x-goog-api-key"], "env-key");
    await saveApiKey(folder, "file-key");
    assert.deepEqual(JSON.parse(await readFile(apiKeyFile(folder), "utf8")), { format: 1, apiKey: "file-key" });
    assert.equal((await stat(apiKeyFile(folder))).mode & 0o777, 0o600);
    assert.equal((await fromEnv.prepare(ask)).headers["x-goog-api-key"], "file-key");
  });
});

test("no key, a broken file or another format number is an error event that names the file", async () => {
  await withFolder(async (folder) => {
    const route = createOfficialSignIn({ dataFolder: folder, env: noEnv, fetch: scriptedFetch([]) });
    const gemini = createGeminiProvider({ signIn: route, fetch: scriptedFetch([]) });
    const send = () => collect(gemini.send({ model: "gemini-3-pro", effort: "low", pieces: [], messages: [], tools: [] }, new AbortController().signal));
    const [missing] = await send();
    assert.ok(missing?.type === "error" && missing.message.includes("gemini-api-key.json") && !missing.retryable);
    await saveApiKey(folder, "k");
    await writeFile(apiKeyFile(folder), "{not json");
    const [broken] = await send();
    assert.ok(broken?.type === "error" && broken.message.includes("not valid JSON"));
    await writeFile(apiKeyFile(folder), JSON.stringify({ format: 2, apiKey: "k" }));
    const [future] = await send();
    assert.ok(future?.type === "error" && future.message.includes("format 2"));
  });
});

test("the call goes to the model's streaming address with the effort as thinking level", async () => {
  await withFolder(async (folder) => {
    const fetch = scriptedFetch([sseResponse([{ candidates: [{ content: { parts: [{ text: "Hi" }] }, finishReason: "STOP" }] }])]);
    const route = createOfficialSignIn({ dataFolder: folder, env: { GEMINI_API_KEY: "k" }, fetch: scriptedFetch([]) });
    const gemini = createGeminiProvider({ signIn: route, fetch });
    const events = await collect(gemini.send({
      model: "gemini-3-pro", effort: "medium",
      pieces: [{ text: "P1", source: { id: "1", label: "One" } }, { text: "P2", source: { id: "2", label: "Two" }, cachePin: "5m" }],
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }], tools: [],
    }, new AbortController().signal));
    assert.deepEqual(events, [{ type: "text", text: "Hi" }, { type: "done", reason: "end" }]);
    const call = fetch.calls[0]!;
    assert.equal(call.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse");
    assert.equal(call.headers["x-goog-api-key"], "k");
    const body = JSON.parse(call.body);
    assert.deepEqual(body.systemInstruction, { parts: [{ text: "P1" }, { text: "P2" }] });
    // gemini-3-pro has low and high; medium falls to the nearest level below it.
    assert.deepEqual(body.generationConfig, { thinkingConfig: { includeThoughts: true, thinkingLevel: "low" } });
  });
});

test("efforts map to thinking levels, budgets, or nothing for models that do not think", () => {
  assert.deepEqual(officialThinking("gemini-3-pro", "high"), { includeThoughts: true, thinkingLevel: "high" });
  assert.deepEqual(officialThinking("gemini-3-flash", "minimal"), { includeThoughts: true, thinkingLevel: "minimal" });
  assert.deepEqual(officialThinking("gemini-2.5-flash", "medium"), { includeThoughts: true, thinkingBudget: 8192 });
  assert.equal(officialThinking("gemini-2.0-flash", "high"), undefined);
});

test("other makers' models are refused before any call", async () => {
  const route = createOfficialSignIn({ dataFolder: nowhere, env: { GEMINI_API_KEY: "k" }, fetch: scriptedFetch([]) });
  await assert.rejects(route.prepare({ ...ask, model: "claude-opus-5" }), /not one of Google's Gemini models/);
});

test("the model list keeps Google's Gemini chat models, page by page, without cache pins", async () => {
  const fetch = scriptedFetch([
    jsonResponse({
      models: [
        { name: "models/gemini-3-pro", displayName: "Gemini 3 Pro", supportedGenerationMethods: ["generateContent", "countTokens"], thinking: true },
        { name: "models/gemini-embedding-001", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
        { name: "models/gemma-3-27b-it", displayName: "Gemma", supportedGenerationMethods: ["generateContent"] },
      ],
      nextPageToken: "two",
    }),
    jsonResponse({ models: [{ name: "models/gemini-2.0-flash", displayName: "Gemini 2.0 Flash", supportedGenerationMethods: ["generateContent"] }] }),
  ]);
  const route = createOfficialSignIn({ dataFolder: nowhere, env: { GEMINI_API_KEY: "k" }, fetch });
  assert.deepEqual(await route.models(), [
    { id: "gemini-3-pro", label: "Gemini 3 Pro", efforts: ["low", "high"], supports: { cachePins: false, images: true, thinking: true } },
    { id: "gemini-2.0-flash", label: "Gemini 2.0 Flash", efforts: [], supports: { cachePins: false, images: true, thinking: false } },
  ]);
  assert.match(fetch.calls[1]!.url, /pageToken=two/);
});

test("a failing model list is an error with the status", async () => {
  const fetch = scriptedFetch([jsonResponse({ error: { code: 403, message: "API key not valid" } }, 403)]);
  const route = createOfficialSignIn({ dataFolder: nowhere, env: { GEMINI_API_KEY: "bad" }, fetch });
  await assert.rejects(route.models(), /status 403: API key not valid/);
});
