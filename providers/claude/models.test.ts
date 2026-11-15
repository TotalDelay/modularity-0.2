import { test } from "node:test";
import assert from "node:assert/strict";
import { createClaudeProvider } from "./claude.ts";
import { collect, plainRequest, testFetch, testSignIn } from "./testing.ts";

const yes = { supported: true };
const no = { supported: false };

const page1 = {
  data: [
    {
      id: "claude-new-6",
      display_name: "Claude New 6",
      capabilities: {
        effort: { supported: true, low: yes, medium: yes, high: yes, xhigh: no, max: yes },
        thinking: { supported: true, types: { adaptive: yes, enabled: yes } },
        image_input: yes,
      },
    },
  ],
  has_more: true,
  last_id: "claude-new-6",
};
const page2 = {
  data: [
    { id: "claude-old-4", display_name: "Claude Old 4", capabilities: { effort: no, thinking: { supported: true, types: { adaptive: no, enabled: yes } } } },
    { id: "claude-plain", display_name: "", capabilities: { thinking: { supported: false, types: {} }, image_input: no } },
    { display_name: "no id" },
  ],
  has_more: false,
  last_id: "claude-plain",
};

test("models: read live, page by page, with efforts and what each supports", async () => {
  const { fetch, seen } = testFetch([{ status: 200, body: JSON.stringify(page1) }, { status: 200, body: JSON.stringify(page2) }]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  assert.deepEqual(await claude.models(), [
    { id: "claude-new-6", label: "Claude New 6", efforts: ["low", "medium", "high", "max"], supports: { cachePins: true, images: true, thinking: true } },
    { id: "claude-old-4", label: "Claude Old 4", efforts: [], supports: { cachePins: true, images: true, thinking: true } },
    { id: "claude-plain", label: "claude-plain", efforts: [], supports: { cachePins: true, images: false, thinking: false } },
  ]);
  assert.equal(seen[0]!.url, "https://api.anthropic.com/v1/models?limit=100");
  assert.equal(seen[1]!.url, "https://api.anthropic.com/v1/models?limit=100&after_id=claude-new-6");
  assert.equal(seen[0]!.headers["x-api-key"], "test-key");
  assert.equal(claude.knownModels().length, 3);
});

test("models: the list decides effort and thinking of later requests", async () => {
  const { fetch, seen } = testFetch([
    { status: 200, body: JSON.stringify(page1) },
    { status: 200, body: JSON.stringify(page2) },
    { status: 400, body: "{}" },
    { status: 400, body: "{}" },
  ]);
  const claude = createClaudeProvider({ signIn: testSignIn, fetch });
  await claude.models();
  await collect(claude.send(plainRequest({ model: "claude-new-6", effort: "xhigh" }), new AbortController().signal));
  await collect(claude.send(plainRequest({ model: "claude-old-4", effort: "low" }), new AbortController().signal));
  const newer = seen[2]!.body as Record<string, unknown>;
  assert.deepEqual(newer.output_config, { effort: "high" });
  assert.deepEqual(newer.thinking, { type: "adaptive", display: "summarized" });
  const older = seen[3]!.body as Record<string, unknown>;
  assert.equal(older.output_config, undefined);
  assert.deepEqual(older.thinking, { type: "enabled", budget_tokens: 2048 });
});

test("models: a refused list is an error with Claude's message", async () => {
  const { fetch } = testFetch([{ status: 401, body: JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }) }]);
  await assert.rejects(createClaudeProvider({ signIn: testSignIn, fetch }).models(), /Claude model list 401: invalid x-api-key/);
});

test("models: the last list is saved, used before the first list read and when Claude cannot be asked", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "claude-models-"));
  try {
    const modelListFile = path.join(folder, "claude-models.json");
    const live = testFetch([{ status: 200, body: JSON.stringify(page1) }, { status: 200, body: JSON.stringify(page2) }]);
    const first = createClaudeProvider({ signIn: testSignIn, fetch: live.fetch, modelListFile });
    await first.models();
    assert.equal(first.modelListProblem(), undefined);
    const saved = JSON.parse(await fs.readFile(modelListFile, "utf8"));
    assert.equal(saved.format, 1);
    assert.equal(saved.models.length, 3);

    // A new start: sending before any list is read uses the saved one for effort and thinking.
    const later = testFetch([{ status: 400, body: "{}" }, { status: 503, body: "Unavailable" }]);
    const second = createClaudeProvider({ signIn: testSignIn, fetch: later.fetch, modelListFile });
    await collect(second.send(plainRequest({ model: "claude-old-4", effort: "max" }), new AbortController().signal));
    assert.deepEqual((later.seen[0]!.body as Record<string, unknown>).thinking, { type: "enabled", budget_tokens: 32000 });
    const offline = await second.models();
    assert.equal(offline.length, 3);
    assert.match(second.modelListProblem() ?? "", /saved one, because Claude could not be asked: Claude model list 503: Unavailable/);

    // No saved list and no answer: the error itself.
    const none = createClaudeProvider({ signIn: testSignIn, fetch: testFetch([{ status: 503, body: "Unavailable" }]).fetch, modelListFile: path.join(folder, "none.json") });
    await assert.rejects(none.models(), /Claude model list 503/);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});
