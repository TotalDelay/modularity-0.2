// Cache pins in the assembly: where they sit, what they cover, and every problem in plain words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../storage/store.ts";
import { StorageError } from "../storage/errors.ts";
import type { CacheRules, Provider } from "../../providers/types.ts";
import { createGeminiProvider } from "../../providers/gemini/gemini.ts";
import { assembleContext } from "./assemble.ts";
import { pinContextOf, refusalOf } from "./pins.ts";

const claudeLike: CacheRules = { most: 4, longerFirst: true, minimumTokens: 3, minimumKnown: true };

/** A provider that is only what the pin checks ask of it. */
function provider(label: string, rules?: CacheRules): Provider {
  const made: Provider = { id: "p", label, models: () => Promise.resolve([]), send: () => { throw new Error("not sent in these tests"); } };
  if (rules) made.cacheRules = () => rules;
  return made;
}

async function setUp(t: { after: (fn: () => Promise<void>) => void }) {
  const folder = await mkdtemp(join(tmpdir(), "modularity-pins-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const store = await openStore(folder);
  const env = await store.createEnvironment({ name: "Lab" });
  const agent = await store.createModule(env.id, { kind: "agent", label: "Agent", settings: { provider: "p", model: "m-1", effort: "low" } });
  const context = async (label: string, files: Record<string, string>) => {
    const module = await store.createModule(env.id, { kind: "context", label });
    for (const [path, text] of Object.entries(files)) await store.writeModuleFile(module.id, path, text);
    return module;
  };
  const assemble = async (rules?: CacheRules, label = "Claude") => {
    const module = await store.loadModule(agent.id);
    if (module.kind !== "agent") throw new Error("not an agent");
    return assembleContext(store, env.id, agent.id, pinContextOf(module.settings, provider(label, rules)));
  };
  return { folder, store, env, agent, context, assemble };
}

test("a wire's pin goes on the last piece it delivers; the conversation pin is listed last with what it covers", async (t) => {
  const { store, env, agent, context, assemble } = await setUp(t);
  const rules = await context("Rules", { "b.md": "B rules text\n", "a.md": "A rules text\n", "c.md": "" });
  const notes = await context("Notes", { "one.md": "1\n2\n3\n4\n", "two.md": "two two two\n" });
  const whole = await store.addWire(env.id, { from: rules.id, to: agent.id, delivers: { kind: "whole" }, pin: "1h" });
  const files = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "files", files: ["two.md", "one.md"] } });
  const lines = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "lines", file: "one.md", from: 2, to: 3 } });
  await store.setWirePin(files.id, "5m");
  await store.setWirePin(lines.id, "5m");

  const { pieces, report } = await assemble(claudeLike);
  // Rules: a.md, b.md (c.md is empty and sends nothing, so b.md is the last piece); Notes: two.md, one.md; lines 2-3.
  assert.deepEqual(pieces.map((piece) => [piece.text, piece.cachePin]), [
    ["A rules text\n", undefined], ["B rules text\n", "1h"], ["two two two\n", undefined], ["1\n2\n3\n4\n", "5m"], ["2\n3\n", "5m"],
  ]);
  assert.deepEqual(report.wires.map((wire) => wire.pieces.map((piece) => piece.cachePin)), [[null, "1h"], [null, "5m"], ["5m"]]);
  const list = report.pins.list;
  assert.deepEqual(list.map((pin) => [pin.kind, pin.wireId, pin.pin, pin.afterPiece, pin.after]), [
    ["wire", whole.id, "1h", 1, '"b.md" of "Rules"'],
    ["wire", files.id, "5m", 3, '"one.md" of "Notes"'],
    ["wire", lines.id, "5m", 4, 'lines 2 to 3 of "one.md" of "Notes"'],
    ["conversation", null, "5m", null, "the last message"],
  ]);
  // Covered tokens: everything before and including the pinned piece (characters / 4, rounded up per piece).
  assert.deepEqual(list.map((pin) => pin.coversTokens), [4 + 4, 8 + 3 + 2, 13 + 1, 14]);
  assert.equal(list[3]?.plusConversation, true);
  assert.deepEqual(report.pins.conversationPin, { pin: "5m", fromDefault: true });
  assert.equal(report.pins.takesPins, true);
  assert.deepEqual(report.pins.problems, []);
  assert.equal(report.totals.pins, 4);
  assert.equal(refusalOf(report.pins), null);
  // Different text before a pin gives a different fingerprint; the same text the same.
  assert.notEqual(list[0]?.piecesFingerprint, list[1]?.piecesFingerprint);
  assert.equal((await assemble(claudeLike)).report.pins.list[1]?.piecesFingerprint, list[1]?.piecesFingerprint);
});

test("a pinned wire that delivers nothing reports that its pin caches nothing", async (t) => {
  const { store, env, agent, context, assemble } = await setUp(t);
  const empty = await context("Empty", {});
  const wire = await store.addWire(env.id, { from: empty.id, to: agent.id, delivers: { kind: "whole" }, pin: "5m" });
  const { pieces, report } = await assemble(claudeLike);
  assert.deepEqual(pieces, []);
  assert.deepEqual(report.wires[0]?.problems.map((problem) => problem.code), ["no-files", "pin-caches-nothing"]);
  assert.match(report.wires[0]?.problems[1]?.message ?? "", /This wire's 5 m pin caches nothing: the wire delivers no text from "Empty"/);
  assert.deepEqual(report.pins.problems.map((problem) => [problem.code, problem.wireId, problem.blocksCall]), [["pin-caches-nothing", wire.id, false]]);
  assert.deepEqual(report.pins.list.map((pin) => pin.kind), ["conversation"]);
});

test("more pins than the provider takes: plain words naming those that would not be sent, and the call is refused", async (t) => {
  const { store, env, agent, context, assemble } = await setUp(t);
  for (const name of ["A", "B", "C", "D"]) {
    const module = await context(name, { [`${name}.md`]: `${name} has some words in it\n` });
    await store.addWire(env.id, { from: module.id, to: agent.id, delivers: { kind: "whole" }, pin: "5m" });
  }
  const { report } = await assemble(claudeLike);
  const problem = report.pins.problems.find((found) => found.code === "too-many-pins");
  assert.ok(problem);
  assert.equal(problem.blocksCall, true);
  assert.equal(problem.message,
    "Claude takes at most 4 cache pins in one request; this agent has 5 (4 on wires and the conversation pin). " +
    "Calls are refused until 1 is removed; with the first 4 kept, this one would not be sent: the conversation pin (5 m).");
  assert.equal(refusalOf(report.pins), problem.message);

  // With the conversation pin off, four fit.
  await store.setModuleSettings(agent.id, { provider: "p", model: "m-1", effort: "low", conversationPin: "off" });
  const fewer = await assemble(claudeLike);
  assert.deepEqual(fewer.report.pins.problems, []);
  assert.deepEqual(fewer.report.pins.conversationPin, { pin: "off", fromDefault: false });
});

test("a 1 h pin after a 5 m pin is refused for a provider that wants longer pins first", async (t) => {
  const { store, env, agent, context, assemble } = await setUp(t);
  const first = await context("First", { "a.md": "first module words\n" });
  const second = await context("Second", { "b.md": "second module words\n" });
  await store.addWire(env.id, { from: first.id, to: agent.id, delivers: { kind: "whole" }, pin: "5m" });
  await store.addWire(env.id, { from: second.id, to: agent.id, delivers: { kind: "whole" }, pin: "1h" });
  await store.setModuleSettings(agent.id, { provider: "p", model: "m-1", effort: "low", conversationPin: "1h" });
  const { report } = await assemble(claudeLike);
  assert.deepEqual(report.pins.problems.map((problem) => problem.code), ["pin-order", "pin-order"]);
  assert.equal(report.pins.problems[0]?.message,
    'The 1 h pin after "b.md" of "Second" comes after the 5 m pin after "a.md" of "First"; Claude takes longer pins first ' +
    "(every 1 h pin before any 5 m pin), so calls are refused until it is moved up or made 5 m.");
  assert.match(report.pins.problems[1]?.message ?? "", /^The conversation pin \(1 h\) comes after the 5 m pin after "a.md" of "First"/);
  assert.ok(refusalOf(report.pins));
  // A provider that does not care about the order has no problem with it.
  assert.deepEqual((await assemble({ ...claudeLike, longerFirst: false })).report.pins.problems, []);
});

test("too little text before a pin: certain or probable, with the number used", async (t) => {
  const { store, env, agent, context, assemble } = await setUp(t);
  const small = await context("Small", { "s.md": "tiny\n" });
  await store.addWire(env.id, { from: small.id, to: agent.id, delivers: { kind: "whole" }, pin: "5m" });
  const known = (await assemble({ ...claudeLike, minimumTokens: 1024 })).report.pins.problems;
  assert.deepEqual(known.map((problem) => [problem.code, problem.blocksCall]), [["pin-too-short", false]]);
  assert.equal(known[0]?.message,
    'The 5 m pin after "s.md" of "Small" covers about 2 tokens; Claude caches only from 1024 tokens on for this model, so this pin caches nothing.');
  const guessed = (await assemble({ ...claudeLike, minimumTokens: 4096, minimumKnown: false })).report.pins.problems;
  assert.equal(guessed[0]?.message,
    'The 5 m pin after "s.md" of "Small" covers about 2 tokens: probably too short to be cached (4096 tokens is used as the smallest Claude caches; the minimum of "m-1" is not known for sure).');
});

test("Gemini takes no pins: they are ignored and said so; a provider not set up cannot be checked", async (t) => {
  const { store, env, agent, context } = await setUp(t);
  const notes = await context("Notes", { "n.md": "notes words\n" });
  await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "whole" }, pin: "1h" });
  const gemini = createGeminiProvider({
    signIn: {
      label: "test", models: () => Promise.resolve([]),
      prepare: () => Promise.reject(new Error("never called here")), unwrap: (frame) => frame as never,
    },
  });
  const settings = { provider: "gemini", model: "gemini-flash", effort: "low" };
  const { report } = await assembleContext(store, env.id, agent.id, pinContextOf(settings, gemini));
  assert.equal(report.pins.takesPins, false);
  assert.deepEqual(report.pins.list.map((pin) => pin.sent), [false, false]);
  assert.deepEqual(report.pins.problems.map((problem) => [problem.code, problem.message]), [
    ["pins-ignored", "Gemini does not take cache pins; pins are ignored for this agent."],
  ]);
  const unknown = await assembleContext(store, env.id, agent.id, pinContextOf({ provider: "claude", model: "x", effort: "low" }, undefined));
  assert.equal(unknown.report.pins.takesPins, null);
  assert.deepEqual(unknown.report.pins.problems.map((problem) => problem.code), ["pins-unchecked"]);
});

test("no pins taken: only pins the user placed are called ignored; the default conversation pin is no problem", async (t) => {
  const { store, env, agent, context } = await setUp(t);
  const notes = await context("Notes", { "n.md": "notes words\n" });
  const wire = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "whole" } });
  const noPins = provider("Gemini");
  const assembled = async (settings: { provider: string; model: string; effort: string; conversationPin?: "off" | "5m" | "1h" }) =>
    (await assembleContext(store, env.id, agent.id, pinContextOf(settings, noPins))).report.pins;
  const base = { provider: "gemini", model: "gemini-flash", effort: "low" };
  // Only the default conversation pin: listed (not sent), no problem.
  const byDefault = await assembled(base);
  assert.deepEqual(byDefault.list.map((pin) => [pin.kind, pin.sent]), [["conversation", false]]);
  assert.deepEqual(byDefault.conversationPin, { pin: "5m", fromDefault: true });
  assert.deepEqual(byDefault.problems, []);
  // The user set the conversation pin himself (even to the same 5 m): said.
  const set = await assembled({ ...base, conversationPin: "5m" });
  assert.deepEqual(set.problems.map((problem) => [problem.code, problem.wireId, problem.blocksCall]), [["pins-ignored", null, false]]);
  // Off and a wire pin: said, because of the wire pin.
  await store.setWirePin(wire.id, "5m");
  const onWire = await assembled({ ...base, conversationPin: "off" });
  assert.deepEqual(onWire.problems.map((problem) => problem.code), ["pins-ignored"]);
  // A wire pin with the default conversation pin: said once.
  assert.deepEqual((await assembled(base)).problems.map((problem) => problem.code), ["pins-ignored"]);
});

test("storage: a wire pin is kept, written as format 2 only while some wire has one, and refused when wrong", async (t) => {
  const { folder, store, env, agent, context } = await setUp(t);
  const notes = await context("Notes", { "n.md": "x\n" });
  const wire = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "whole" } });
  const wiresFile = join(folder, "environments", env.folder, "wires.json");
  assert.equal(JSON.parse(await readFile(wiresFile, "utf8")).format, 1);
  assert.equal((await store.setWirePin(wire.id, "1h")).pin, "1h");
  const stored = JSON.parse(await readFile(wiresFile, "utf8"));
  assert.equal(stored.format, 2);
  assert.equal(stored.wires[0].pin, "1h");
  assert.equal((await openStore(folder).then((again) => again.listWires(env.id)))[0]?.pin, "1h");
  // Moving keeps the pin.
  assert.equal((await store.moveWire(wire.id, 0))[0]?.pin, "1h");
  const cleared = await store.setWirePin(wire.id, null);
  assert.equal("pin" in cleared, false);
  assert.equal(JSON.parse(await readFile(wiresFile, "utf8")).format, 1);
  await assert.rejects(store.setWirePin(wire.id, "2h" as never), (error: unknown) => error instanceof StorageError && error.code === "invalid" && /"5m" or "1h"/.test(error.message));
});

test("storage: the conversation pin is kept through settings that do not name it; missing reads as 5 m", async (t) => {
  const { folder, store, env, agent } = await setUp(t);
  assert.equal("conversationPin" in agent.settings, false);
  const moduleFile = join(folder, "environments", env.folder, "modules", agent.folder, "module.json");
  assert.equal(JSON.parse(await readFile(moduleFile, "utf8")).format, 1);
  await store.setModuleSettings(agent.id, { provider: "p", model: "m-1", effort: "low", conversationPin: "off" });
  assert.equal(JSON.parse(await readFile(moduleFile, "utf8")).format, 2);
  const kept = await store.setModuleSettings(agent.id, { provider: "p", model: "m-2", effort: "high" });
  assert.deepEqual(kept.settings, { provider: "p", model: "m-2", effort: "high", conversationPin: "off" });
  await assert.rejects(store.setModuleSettings(agent.id, { provider: "p", model: "m", effort: "low", conversationPin: "10m" as never }),
    /"off", "5m" or "1h"/);
  await assert.rejects(store.setModuleSettings(agent.id, { provider: "p", model: "m", effort: "low", prompt: "x" } as never),
    /only provider, model, effort and its conversation pin/);
});
