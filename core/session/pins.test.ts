// Cache pins through the turn: where they go in the request, the refusal of pins the provider would refuse,
// what the call file keeps, and the warmth after each call (and rebuilt from the call files).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLab, eventLog, tempFolder } from "./testing.ts";
import { openSessions } from "./sessions.ts";
import { openStore } from "../storage/store.ts";
import { agentAssembly } from "../cache/report.ts";
import { WARMTH_FILE, openWarmth } from "../cache/warmth.ts";
import { createProviderRegistry } from "../../providers/registry.ts";
import { createClaudeProvider } from "../../providers/claude/claude.ts";
import { messageStart, testFetch, testSignIn } from "../../providers/claude/testing.ts";
import type { CacheRules } from "../../providers/types.ts";
import type { FakeStep } from "../../providers/fake/fake.ts";

const rules: CacheRules = { most: 4, longerFirst: true, minimumTokens: 1, minimumKnown: true };
const answer = (usage: { cacheRead: number; cacheWrite: number }): FakeStep[] => [
  { type: "text", text: "ok" }, { type: "usage", input: 3, output: 1, ...usage },
];

test("wire pins go on the last piece of their wire, the conversation pin on the last message; warmth follows the usage", async (t) => {
  const lab = await makeLab(t, [answer({ cacheRead: 0, cacheWrite: 20 }), answer({ cacheRead: 20, cacheWrite: 5 })], {}, { cacheRules: rules });
  const [, second] = await lab.store.listWiresTo(lab.environmentId, lab.agentId);
  await lab.store.setWirePin(second!.id, "5m");
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "Hello");
  await lab.sessions.whenIdle(session.id);

  const sent = lab.fake.requests[0]!;
  assert.deepEqual(sent.pieces.map((piece) => [piece.text, piece.cachePin]), [["first text\n", undefined], ["second text\n", "5m"]]);
  assert.deepEqual(sent.messages, [{ role: "user", content: [{ type: "text", text: "Hello" }], cachePin: "5m" }]);
  // The stored conversation stays exactly as typed: the pin is only in the request and in the call file.
  assert.deepEqual((await lab.sessions.loadSession(session.id)).messages[0], { role: "user", content: [{ type: "text", text: "Hello" }] });
  const [record] = await lab.sessions.listCalls(session.id);
  assert.deepEqual(record?.pins.map((pin) => [pin.kind, pin.id, pin.pin, pin.messageCount, pin.continues]), [
    ["wire", second!.id, "5m", null, null], ["conversation", "conversation", "5m", 1, null],
  ]);
  assert.deepEqual(record?.pieces.map((piece) => piece.cachePin), [undefined, "5m"]);
  const changed = await lab.events.waitFor("warmth.changed");
  assert.deepEqual(changed.entries.map((entry) => [entry.pin, entry.state, entry.model]), [
    [second!.id, "written", "fake-model"], ["conversation", "written", "fake-model"],
  ]);
  assert.equal(changed.agent, lab.agentId);
  assert.equal(changed.problem, null);

  await lab.sessions.send(session.id, "Again");
  await lab.sessions.whenIdle(session.id);
  const calls = await lab.sessions.listCalls(session.id);
  assert.equal(calls[1]?.pins[1]?.continues, 1, "the second call carries on from the first one's conversation");
  assert.equal(lab.fake.requests[1]?.messages.at(-1)?.cachePin, "5m");
  assert.equal(lab.fake.requests[1]?.messages[0]?.cachePin, undefined, "only the last message carries the pin");

  const providers = createProviderRegistry();
  providers.register(lab.fake);
  const { report } = await agentAssembly({ store: lab.store, providers, warmth: lab.sessions.warmth }, lab.environmentId, lab.agentId);
  assert.deepEqual(report.pins.list.map((pin) => [pin.kind, pin.warmth.map((warmth) => [warmth.model, warmth.state, warmth.warm])]), [
    ["wire", [["fake-model", "confirmed", true]]], ["conversation", [["fake-model", "confirmed", true]]],
  ]);
  const warmUntil = report.pins.list[0]?.warmth[0]?.warmUntil ?? 0;
  assert.ok(warmUntil > Date.now() + 4 * 60_000 && warmUntil <= Date.now() + 5 * 60_000);

  // The text before the wire pin changes: that pin is cold, "the text changed".
  await lab.store.writeModuleFile(lab.first.id, "a.md", "first text, edited\n");
  const after = (await agentAssembly({ store: lab.store, providers, warmth: lab.sessions.warmth }, lab.environmentId, lab.agentId)).report;
  assert.deepEqual(after.pins.list.map((pin) => pin.warmth[0]?.words), ["cold: the text changed", "cold: the text changed"]);

  // The warmth file is only an index: rebuilt from the call files it says the same.
  const file = join(lab.dataDir, WARMTH_FILE);
  const kept = JSON.parse(await readFile(file, "utf8"));
  assert.equal(kept.format, 1);
  await rm(file);
  const rebuilt = openWarmth(lab.dataDir);
  assert.deepEqual(await rebuilt.load(), []);
  assert.deepEqual(await rebuilt.entriesFor(lab.agentId), kept.entries);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), kept);
  // A broken file is rebuilt too, and says so.
  await writeFile(file, "{ not json");
  const fromBroken = openWarmth(lab.dataDir);
  const problems = await fromBroken.load();
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /not valid JSON.*rebuilt from the call files/);
  assert.deepEqual(await fromBroken.entriesFor(lab.agentId), kept.entries);
});

test("more pins than the provider takes: the call is refused with the report's own words and nothing is sent", async (t) => {
  const lab = await makeLab(t, [answer({ cacheRead: 0, cacheWrite: 0 })], {}, { cacheRules: { ...rules, most: 2 } });
  for (const wire of await lab.store.listWiresTo(lab.environmentId, lab.agentId)) await lab.store.setWirePin(wire.id, "5m");
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "Hello");
  await lab.sessions.whenIdle(session.id);
  const view = await lab.sessions.loadSession(session.id);
  const providers = createProviderRegistry();
  providers.register(lab.fake);
  const { report } = await agentAssembly({ store: lab.store, providers, warmth: lab.sessions.warmth }, lab.environmentId, lab.agentId);
  const words = report.pins.problems.find((problem) => problem.code === "too-many-pins")?.message;
  assert.ok(words);
  assert.match(words, /this one would not be sent: the conversation pin \(5 m\)\.$/);
  assert.equal(view.session.state, "error");
  assert.equal(view.session.error, words);
  assert.equal((await lab.events.waitFor("turn.error")).message, words);
  assert.equal(lab.fake.requests.length, 0);
  assert.deepEqual(await lab.sessions.listCalls(session.id), []);
});

test("a provider that takes no pins gets none, even with pins set; nothing is kept as warm", async (t) => {
  const lab = await makeLab(t, [answer({ cacheRead: 0, cacheWrite: 0 })]);
  const [first] = await lab.store.listWiresTo(lab.environmentId, lab.agentId);
  await lab.store.setWirePin(first!.id, "1h");
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "Hello");
  await lab.sessions.whenIdle(session.id);
  const sent = lab.fake.requests[0]!;
  assert.ok(sent.pieces.every((piece) => piece.cachePin === undefined));
  assert.ok(sent.messages.every((message) => message.cachePin === undefined));
  const [record] = await lab.sessions.listCalls(session.id);
  assert.deepEqual(record?.pins, []);
  assert.deepEqual(record?.assembly.pins.problems.map((problem) => problem.message), ["Fake does not take cache pins; pins are ignored for this agent."]);
  assert.deepEqual(lab.events.ofType("warmth.changed"), []);
});

test("Claude: pins become cache marks where placed; more than 4 is refused before anything reaches Claude", async (t) => {
  const dataDir = await tempFolder(t);
  const store = await openStore(dataDir);
  const env = await store.createEnvironment({ name: "Claude pins" });
  const agent = await store.createModule(env.id, { kind: "agent", label: "Agent", settings: { provider: "claude", model: "claude-test-1", effort: "medium" } });
  const rules = await store.createModule(env.id, { kind: "context", label: "Rules" });
  await store.writeModuleFile(rules.id, "a.md", "Rule one.\n");
  await store.writeModuleFile(rules.id, "b.md", "Rule two.\n");
  const wire = await store.addWire(env.id, { from: rules.id, to: agent.id, delivers: { kind: "whole" }, pin: "1h" });
  const reply = {
    stream: [
      messageStart({ input_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 4200, output_tokens: 1 }),
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Fine." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ],
  };
  const claudeFetch = testFetch([reply]);
  const providers = createProviderRegistry();
  const claude = createClaudeProvider({ signIn: testSignIn, fetch: claudeFetch.fetch });
  claude.cacheScope = "official";
  providers.register(claude);
  const events = eventLog();
  const sessions = openSessions({ store, providers, publish: events.publish, retryDelay: () => 10 });
  t.after(() => sessions.close());
  const session = await sessions.createSession({ environmentId: env.id, agentModuleId: agent.id });
  await sessions.send(session.id, "Hi");
  await sessions.whenIdle(session.id);

  const body = claudeFetch.seen[0]!.body as { system: unknown[]; messages: { content: unknown[] }[] };
  assert.deepEqual(body.system, [
    { type: "text", text: "Rule one.\n" },
    { type: "text", text: "Rule two.\n", cache_control: { type: "ephemeral", ttl: "1h" } },
  ]);
  assert.deepEqual(body.messages.at(-1)?.content, [{ type: "text", text: "Hi", cache_control: { type: "ephemeral", ttl: "5m" } }]);
  const [record] = await sessions.listCalls(session.id);
  assert.equal(record?.cacheScope, "official");
  const changed = await events.waitFor("warmth.changed");
  assert.deepEqual(changed.entries.map((entry) => [entry.pin, entry.scope, entry.state]), [[wire.id, "official", "written"], ["conversation", "official", "written"]]);
  // The model's minimum is not known for "claude-test-1", so the report says "probably" with the number used.
  const { report } = await agentAssembly({ store, providers, warmth: sessions.warmth }, env.id, agent.id);
  assert.match(report.pins.problems[0]?.message ?? "", /probably too short to be cached \(4096 tokens is used/);

  for (const label of ["C", "D", "E"]) {
    const more = await store.createModule(env.id, { kind: "context", label });
    await store.writeModuleFile(more.id, "x.md", `${label} text\n`);
    await store.addWire(env.id, { from: more.id, to: agent.id, delivers: { kind: "whole" }, pin: "1h" });
  }
  await sessions.send(session.id, "And again");
  await sessions.whenIdle(session.id);
  assert.equal(claudeFetch.seen.length, 1, "the refused call never reached Claude");
  const view = await sessions.loadSession(session.id);
  assert.equal(view.session.state, "error");
  assert.match(view.session.error ?? "", /^Claude takes at most 4 cache pins in one request; this agent has 5 \(4 on wires and the conversation pin\)/);
});
