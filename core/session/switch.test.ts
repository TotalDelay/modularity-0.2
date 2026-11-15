// A session whose agent changes provider half-way (PA1): the recorded history of one provider (its thinking
// with signatures, a tool call and its result) must be sent to the other provider in a form it accepts.
// Both providers run for real on recorded streams through a replaceable fetch; nothing reaches the network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../storage/store.ts";
import { createProviderRegistry } from "../../providers/registry.ts";
import { createClaudeProvider } from "../../providers/claude/claude.ts";
import { messageStart, testFetch, testSignIn } from "../../providers/claude/testing.ts";
import type { Reply } from "../../providers/claude/testing.ts";
import { createGeminiProvider } from "../../providers/gemini/gemini.ts";
import type { GeminiRoute } from "../../providers/gemini/route.ts";
import { scriptedFetch, sseResponse } from "../../providers/gemini/testing.ts";
import type { FetchAnswer } from "../../providers/gemini/testing.ts";
import { standInSignature } from "../../providers/gemini/translate.ts";
import { openSessions } from "./sessions.ts";
import { eventLog, tempFolder } from "./testing.ts";
import type { Tool } from "./types.ts";

const read: Tool = {
  name: "read",
  description: "Reads a file.",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
  run: () => Promise.resolve("file text"),
};

/** A Gemini route for tests: the shared body goes out unchanged to a made-up address. */
const geminiRoute: GeminiRoute = {
  label: "test",
  models: () => Promise.resolve([]),
  prepare: (request) => Promise.resolve({ url: `https://example.invalid/${request.model}`, headers: {}, body: JSON.stringify(request.body) }),
  unwrap: (frame) => frame as never,
};

const claudeSettings = { provider: "claude", model: "claude-test-1", effort: "medium" };
const geminiSettings = { provider: "gemini", model: "gemini-test", effort: "medium" };

async function setup(
  t: { after: (fn: () => Promise<void> | void) => void }, first: typeof claudeSettings, claudeReplies: Reply[],
  geminiAnswers: FetchAnswer[], tools: Tool[] = [read],
) {
  const dataDir = await tempFolder(t);
  const store = await openStore(dataDir);
  const env = await store.createEnvironment({ name: "Switch" });
  const agent = await store.createModule(env.id, { kind: "agent", label: "Agent", settings: first });
  const rules = await store.createModule(env.id, { kind: "context", label: "Rules" });
  await store.writeModuleFile(rules.id, "rules.md", "Be brief.\n");
  await store.addWire(env.id, { from: rules.id, to: agent.id, delivers: { kind: "whole" } });
  const claudeFetch = testFetch(claudeReplies);
  const geminiFetch = scriptedFetch(geminiAnswers);
  const providers = createProviderRegistry();
  providers.register(createClaudeProvider({ signIn: testSignIn, fetch: claudeFetch.fetch }));
  providers.register(createGeminiProvider({ signIn: geminiRoute, fetch: geminiFetch }));
  const events = eventLog();
  const sessions = openSessions({ store, providers, publish: events.publish, tools, retryDelay: () => 10 });
  t.after(() => sessions.close());
  const session = await sessions.createSession({ environmentId: env.id, agentModuleId: agent.id });
  return { store, agent, sessions, session, events, claudeFetch, geminiFetch };
}

const claudeToolAnswer: Reply = {
  stream: [
    messageStart({ input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 }),
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Read the file first." } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "claude-signature==" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Reading it." } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_01", name: "read", input: {} } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"path\":\"a.md\"}" } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } },
    { type: "message_stop" },
  ],
};

function claudeText(text: string): Reply {
  return {
    stream: [
      messageStart({ input_tokens: 30, output_tokens: 1 }),
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ],
  };
}

const geminiToolAnswer = () => sseResponse([
  { candidates: [{ content: { role: "model", parts: [{ text: "Read the file first.", thought: true, thoughtSignature: "gemini-thought-sig" }] } }] },
  { candidates: [{ content: { role: "model", parts: [{ text: "Reading it." }] } }] },
  {
    candidates: [{
      content: { role: "model", parts: [{ functionCall: { id: "fc_1", name: "read", args: { path: "a.md" } }, thoughtSignature: "gemini-call-sig" }] },
      finishReason: "STOP",
    }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
  },
]);

const geminiText = (text: string) => sseResponse([
  { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 2 } },
]);

test("Claude to Gemini: Claude's thinking is left out, its tool call and result stay a call and a result without its signature", async (t) => {
  const lab = await setup(t, claudeSettings, [claudeToolAnswer, claudeText("Done.")], [geminiText("Fine.")]);
  await lab.sessions.send(lab.session.id, "Read a.md");
  await lab.sessions.whenIdle(lab.session.id);
  const stored = (await lab.sessions.loadSession(lab.session.id)).messages;
  assert.deepEqual(stored[1]?.content, [
    { type: "thinking", text: "Read the file first.", provider: "claude", signature: "claude-signature==" },
    { type: "text", text: "Reading it." },
    { type: "toolCall", id: "toolu_01", name: "read", input: { path: "a.md" }, provider: "claude" },
  ]);

  await lab.store.setModuleSettings(lab.agent.id, geminiSettings);
  await lab.sessions.send(lab.session.id, "And now?");
  await lab.sessions.whenIdle(lab.session.id);
  const view = await lab.sessions.loadSession(lab.session.id);
  assert.equal(view.session.state, "idle");
  assert.deepEqual(view.messages.at(-1), { role: "assistant", content: [{ type: "text", text: "Fine." }] });

  assert.equal(lab.geminiFetch.calls.length, 1);
  assert.deepEqual(JSON.parse(lab.geminiFetch.calls[0]!.body), {
    contents: [
      { role: "user", parts: [{ text: "Read a.md" }] },
      {
        role: "model",
        parts: [
          { text: "Reading it." },
          { thoughtSignature: standInSignature, functionCall: { id: "toolu_01", name: "read", args: { path: "a.md" } } },
        ],
      },
      { role: "user", parts: [{ functionResponse: { id: "toolu_01", name: "read", response: { output: "file text" } } }] },
      { role: "model", parts: [{ text: "Done." }] },
      { role: "user", parts: [{ text: "And now?" }] },
    ],
    generationConfig: { thinkingConfig: { includeThoughts: true } },
    systemInstruction: { parts: [{ text: "Be brief.\n" }] },
    tools: [{ functionDeclarations: [{ name: "read", description: "Reads a file.", parameters: read.inputSchema }] }],
  });
});

test("Gemini to Claude: Gemini's thinking is left out, its tool call and result become plain text", async (t) => {
  const lab = await setup(t, geminiSettings, [claudeText("Fine.")], [geminiToolAnswer(), geminiText("Done.")]);
  await lab.sessions.send(lab.session.id, "Read a.md");
  await lab.sessions.whenIdle(lab.session.id);
  const stored = (await lab.sessions.loadSession(lab.session.id)).messages;
  assert.deepEqual(stored[1]?.content, [
    { type: "thinking", text: "Read the file first.", provider: "gemini", signature: "google:gemini-thought-sig" },
    { type: "text", text: "Reading it." },
    { type: "toolCall", id: "fc_1", name: "read", input: { path: "a.md" }, provider: "gemini", signature: "google:gemini-call-sig" },
  ]);

  await lab.store.setModuleSettings(lab.agent.id, claudeSettings);
  await lab.sessions.send(lab.session.id, "And now?");
  await lab.sessions.whenIdle(lab.session.id);
  const view = await lab.sessions.loadSession(lab.session.id);
  assert.equal(view.session.state, "idle");
  assert.deepEqual(view.messages.at(-1), { role: "assistant", content: [{ type: "text", text: "Fine." }] });

  assert.equal(lab.claudeFetch.seen.length, 1);
  assert.deepEqual(lab.claudeFetch.seen[0]!.body, {
    model: "claude-test-1",
    max_tokens: 64000,
    stream: true,
    system: [{ type: "text", text: "Be brief.\n" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Read a.md" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Reading it." }, { type: "text", text: "[Called tool read with {\"path\":\"a.md\"}]" }],
      },
      { role: "user", content: [{ type: "text", text: "[Tool read result]: file text" }] },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
      // The agent's conversation pin (default 5 m) on the last message: Claude takes pins.
      { role: "user", content: [{ type: "text", text: "And now?", cache_control: { type: "ephemeral", ttl: "5m" } }] },
    ],
    tools: [{ name: "read", description: "Reads a file.", input_schema: read.inputSchema }],
    thinking: { type: "adaptive", display: "summarized" },
    context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
    output_config: { effort: "medium" },
  });
});

test("a switch in the middle of a turn: Claude's tool call is answered by Gemini in the same turn", async (t) => {
  // The tool switches the agent to Gemini while it runs, so the call after its result goes to Gemini.
  let switchAgent = () => Promise.resolve();
  const switching: Tool = {
    ...read,
    run: async () => {
      await switchAgent();
      return "file text";
    },
  };
  const lab = await setup(t, claudeSettings, [claudeToolAnswer], [geminiText("Done.")], [switching]);
  switchAgent = async () => {
    await lab.store.setModuleSettings(lab.agent.id, geminiSettings);
  };
  await lab.sessions.send(lab.session.id, "Read a.md");
  await lab.sessions.whenIdle(lab.session.id);
  const view = await lab.sessions.loadSession(lab.session.id);
  assert.equal(view.session.state, "idle", String(view.session.error));
  assert.deepEqual(view.messages.at(-1), { role: "assistant", content: [{ type: "text", text: "Done." }] });
  const body = JSON.parse(lab.geminiFetch.calls[0]!.body);
  assert.deepEqual(body.contents.slice(1), [
    {
      role: "model",
      parts: [
        { text: "Reading it." },
        { thoughtSignature: standInSignature, functionCall: { id: "toolu_01", name: "read", args: { path: "a.md" } } },
      ],
    },
    { role: "user", parts: [{ functionResponse: { id: "toolu_01", name: "read", response: { output: "file text" } } }] },
  ]);
});
