import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPersonalSignIn, credentialsFile, modelsFromList, readCredentials, writeCredentials } from "./personal.ts";
import type { PersonalCredentials } from "./personal.ts";
import { startLogin } from "./login.ts";
import { createGeminiProvider } from "../gemini.ts";
import { collect, jsonResponse, scriptedFetch, sseResponse } from "../testing.ts";

async function withFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "gemini-personal-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

const made: PersonalCredentials = {
  format: 1, accessToken: "old-token", refreshToken: "refresh-1", expiresAt: 0, clientId: "client-1", clientSecret: "made-up-secret",
};

const catalog = {
  models: {
    "gemini-9-pro-low": { displayName: "Gemini 9 Pro (Low)", modelProvider: "MODEL_PROVIDER_GOOGLE" },
    "gemini-9-pro-high": { displayName: "Gemini 9 Pro (High)", modelProvider: "MODEL_PROVIDER_GOOGLE" },
    "gemini-9-flash": { displayName: "Gemini 9 Flash" },
    "gemini-old": { displayName: "Old", disabled: true },
    "claude-opus-9-high": { displayName: "Claude Opus 9", modelProvider: "MODEL_PROVIDER_ANTHROPIC" },
    "gpt-oss-120b": { displayName: "GPT-OSS" },
  },
  agentModelSorts: [{ groups: [{ modelIds: ["gemini-9-pro-high", "claude-opus-9-high", "gemini-9-flash", "gemini-9-pro-low", "gpt-oss-120b", "gemini-old"] }] }],
};

test("only Google's own models are offered, one per model with its effort levels in order", () => {
  assert.deepEqual(modelsFromList(catalog), [
    { id: "gemini-9-pro", label: "Gemini 9 Pro", efforts: ["low", "high"], supports: { cachePins: false, images: true, thinking: true } },
    { id: "gemini-9-flash", label: "Gemini 9 Flash", efforts: [], supports: { cachePins: false, images: true, thinking: true } },
  ]);
});

test("a send renews an expired token, wraps the request and reads the wrapped answer", async () => {
  await withFolder(async (folder) => {
    await writeCredentials(folder, { ...made, project: "project-1" });
    const routeFetch = scriptedFetch([
      jsonResponse({ access_token: "new-token", expires_in: 3600 }),
      jsonResponse(catalog),
    ]);
    const streamFetch = scriptedFetch([sseResponse([
      { response: { candidates: [{ content: { parts: [{ text: "Hi" }] } }] } },
      { response: { candidates: [{ content: { parts: [{ text: "!" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2 } } },
    ])]);
    const gemini = createGeminiProvider({ signIn: createPersonalSignIn({ dataFolder: folder, fetch: routeFetch }), fetch: streamFetch });
    const events = await collect(gemini.send({
      model: "gemini-9-pro", effort: "medium",
      pieces: [{ text: "Piece A", source: { id: "a", label: "A" } }, { text: "Piece B", source: { id: "b", label: "B" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }], tools: [],
    }, new AbortController().signal));
    assert.deepEqual(events, [
      { type: "text", text: "Hi" },
      { type: "text", text: "!" },
      { type: "usage", input: 9, cacheRead: 0, cacheWrite: 0, output: 2 },
      { type: "done", reason: "end" },
    ]);

    const [renew, list] = routeFetch.calls;
    assert.equal(renew!.url, "https://oauth2.googleapis.com/token");
    assert.equal(new URLSearchParams(renew!.body).get("refresh_token"), "refresh-1");
    assert.equal(new URLSearchParams(renew!.body).get("client_secret"), "made-up-secret");
    assert.match(list!.url, /:fetchAvailableModels$/);
    assert.deepEqual(JSON.parse(list!.body), { project: "project-1" });
    assert.equal((await readCredentials(folder)).accessToken, "new-token");

    const call = streamFetch.calls[0]!;
    assert.equal(call.url, "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    assert.equal(call.headers.authorization, "Bearer new-token");
    const body = JSON.parse(call.body);
    // medium is not offered: the nearest level below it is used, as part of the model id.
    assert.equal(body.model, "gemini-9-pro-low");
    assert.equal(body.project, "project-1");
    assert.equal(body.requestType, "agent");
    assert.match(body.requestId, /^agent-/);
    assert.equal(body.request.model, "gemini-9-pro-low");
    assert.deepEqual(body.request.systemInstruction, { parts: [{ text: "Piece A" }, { text: "Piece B" }] });
    assert.deepEqual(body.request.contents, [{ role: "user", parts: [{ text: "Hello" }] }]);
  });
});

test("an account without a project is set up once, on the free tier if it has none", async () => {
  await withFolder(async (folder) => {
    await writeCredentials(folder, { ...made, accessToken: "valid", expiresAt: Date.now() + 3_600_000 });
    const fetch = scriptedFetch([
      jsonResponse({ allowedTiers: [{ id: "free-tier" }] }),
      jsonResponse({ done: true, response: { cloudaicompanionProject: { id: "free-project" } } }),
      jsonResponse(catalog),
    ]);
    const route = createPersonalSignIn({ dataFolder: folder, fetch });
    await route.models();
    assert.deepEqual(fetch.calls.map((c) => c.url.split(":").at(-1)), ["loadCodeAssist", "onboardUser", "fetchAvailableModels"]);
    assert.deepEqual(JSON.parse(fetch.calls[1]!.body), { tierId: "free-tier", metadata: { ideType: "ANTIGRAVITY" } });
    assert.equal((await readCredentials(folder)).project, "free-project");
  });
});

test("a required account check is an error with Google's address", async () => {
  await withFolder(async (folder) => {
    await writeCredentials(folder, { ...made, accessToken: "valid", expiresAt: Date.now() + 3_600_000 });
    const fetch = scriptedFetch([jsonResponse({ ineligibleTiers: [{ reasonCode: "VALIDATION_REQUIRED", validationUrl: "https://example.invalid/check" }] })]);
    const gemini = createGeminiProvider({ signIn: createPersonalSignIn({ dataFolder: folder, fetch }), fetch: scriptedFetch([]) });
    const events = await collect(gemini.send({ model: "gemini-9-pro", effort: "low", pieces: [], messages: [], tools: [] }, new AbortController().signal));
    assert.equal(events.length, 1);
    assert.ok(events[0]?.type === "error" && events[0].message.includes("https://example.invalid/check"));
  });
});

test("not signed in, a lost sign-in, and other makers' models are clear errors", async () => {
  await withFolder(async (folder) => {
    const route = createPersonalSignIn({ dataFolder: folder, fetch: scriptedFetch([jsonResponse({ error: "invalid_grant" }, 400)]) });
    const ask = { model: "gemini-9-pro", effort: "low", body: { contents: [], generationConfig: {} }, signal: new AbortController().signal };
    await assert.rejects(route.prepare(ask), /not signed in/);
    await writeCredentials(folder, made);
    await assert.rejects(route.prepare(ask), /sign in again/);
    await assert.rejects(route.prepare({ ...ask, model: "claude-opus-9" }), /not one of Google's Gemini models/);
  });
});

test("after a refused sign-in the next call renews the token", async () => {
  await withFolder(async (folder) => {
    await writeCredentials(folder, { ...made, accessToken: "valid", expiresAt: Date.now() + 3_600_000, project: "p" });
    const fetch = scriptedFetch([jsonResponse(catalog), jsonResponse({ access_token: "renewed" }), jsonResponse(catalog)]);
    const route = createPersonalSignIn({ dataFolder: folder, fetch });
    const ask = { model: "gemini-9-flash", effort: "low", body: { contents: [], generationConfig: {} }, signal: new AbortController().signal };
    assert.equal((await route.prepare(ask)).headers.authorization, "Bearer valid");
    route.signInRefused?.(401);
    assert.equal((await route.prepare(ask)).headers.authorization, "Bearer renewed");
  });
});

test("signing in: the code coming back is exchanged and saved, with the account set up", async () => {
  await withFolder(async (folder) => {
    const claims = Buffer.from(JSON.stringify({ email: "person@example.com" })).toString("base64url");
    const fetch = scriptedFetch([
      jsonResponse({ access_token: "a1", refresh_token: "r1", expires_in: 3600, id_token: `x.${claims}.y` }),
      jsonResponse({ cloudaicompanionProject: "own-project", currentTier: { id: "standard-tier" } }),
    ]);
    const login = await startLogin({ dataFolder: folder, fetch, clientSecret: "made-up-secret", clientId: "made-up-client-id", port: 0 });
    const asked = new URL(login.url);
    assert.equal(asked.host, "accounts.google.com");
    assert.equal(asked.searchParams.get("client_id"), "made-up-client-id");
    assert.equal(asked.searchParams.get("code_challenge_method"), "S256");
    const back = new URL(asked.searchParams.get("redirect_uri")!);
    back.searchParams.set("code", "one-time-code");
    back.searchParams.set("state", asked.searchParams.get("state")!);
    const page = await globalThis.fetch(back.href.replace("localhost", "127.0.0.1"));
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Signed in as person@example\.com/);
    assert.deepEqual(await login.finished, { email: "person@example.com" });
    const form = new URLSearchParams(fetch.calls[0]!.body);
    assert.equal(form.get("code"), "one-time-code");
    assert.equal(form.get("client_id"), "made-up-client-id");
    assert.ok(form.get("code_verifier"));
    const saved = await readCredentials(folder);
    assert.equal(saved.refreshToken, "r1");
    assert.equal(saved.project, "own-project");
    assert.equal(saved.email, "person@example.com");
    assert.ok(credentialsFile(folder).startsWith(folder));
  });
});

test("signing in: a wrong state is refused, and there is no sign-in without a client secret or client id", async () => {
  await withFolder(async (folder) => {
    await assert.rejects(startLogin({ dataFolder: folder, env: {}, port: 0 }), /client secret/);
    await assert.rejects(startLogin({ dataFolder: folder, clientSecret: "s", env: {}, port: 0 }), /set GEMINI_PERSONAL_CLIENT_ID/);
    const login = await startLogin({ dataFolder: folder, fetch: scriptedFetch([]), clientSecret: "s", env: { GEMINI_PERSONAL_CLIENT_ID: "id" }, port: 0 });
    const back = new URL(new URL(login.url).searchParams.get("redirect_uri")!);
    back.searchParams.set("code", "c");
    back.searchParams.set("state", "forged");
    const finished = assert.rejects(login.finished, /cancelled or failed/);
    const page = await globalThis.fetch(back.href.replace("localhost", "127.0.0.1"));
    assert.equal(page.status, 400);
    await page.text();
    await finished;
  });
});
