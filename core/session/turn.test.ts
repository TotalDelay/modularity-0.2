import { test } from "node:test";
import assert from "node:assert/strict";
import { gate, makeLab } from "./testing.ts";
import { INTERRUPTED_TEXT, STOPPED_TEXT } from "./history.ts";
import type { Tool } from "./types.ts";
import type { JsonObject } from "../../providers/types.ts";

const echo: Tool = {
  name: "echo",
  description: "Gives its text back.",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  run: (input) => Promise.resolve(`echo: ${String(input.text)}`),
};

const call = (id: string, name: string, input: JsonObject = {}) => ({ type: "toolCall" as const, id, name, input });

test("a plain answer is stored, published and counted", async (t) => {
  const lab = await makeLab(t, [[
    { type: "text", text: "Hel" }, { type: "text", text: "lo." },
    { type: "usage", input: 10, cacheRead: 2, cacheWrite: 3, output: 4 },
  ]]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  assert.match(session.id, /^ses_[0-9a-z]{12}$/);
  const sent = await lab.sessions.send(session.id, "  Say   hello\nplease ");
  assert.equal(sent.queued, false);
  await lab.sessions.whenIdle(session.id);

  const view = await lab.sessions.loadSession(session.id);
  assert.equal(view.session.state, "idle");
  assert.equal(view.session.title, "Say hello please");
  assert.deepEqual(view.messages, [
    { role: "user", content: [{ type: "text", text: "  Say   hello\nplease " }] },
    { role: "assistant", content: [{ type: "text", text: "Hello." }] },
  ]);
  assert.deepEqual(view.meta.map((m) => m.from), ["user", "model"]);
  assert.equal(view.meta[1]?.call, 1);

  const chunks = lab.events.ofType("text.chunk");
  assert.deepEqual(chunks.map((c) => [c.text, c.index, c.call]), [["Hel", 1, 1], ["lo.", 1, 1]]);
  assert.deepEqual(lab.events.ofType("message.added").map((e) => e.index), [0, 1]);
  const ended = await lab.events.waitFor("call.ended");
  assert.deepEqual(ended.usage, { input: 10, cacheRead: 2, cacheWrite: 3, output: 4 });
  assert.deepEqual(ended.outcome, { kind: "done", reason: "end" });
  const [record] = await lab.sessions.listCalls(session.id);
  assert.deepEqual(record?.usage, { input: 10, cacheRead: 2, cacheWrite: 3, output: 4 });
  assert.equal(record?.model, "fake-model");
  assert.equal(record?.effort, "low");
  assert.equal(record?.provider, "fake");
  for (const event of lab.events.all) {
    assert.equal(event.session, session.id);
    assert.equal(typeof event.at, "number");
  }
  const states = lab.events.ofType("session.changed").map((e) => e.summary.state);
  assert.equal(states.at(-1), "idle");
  assert.ok(states.includes("running"));
});

test("pieces arrive in wire order and are assembled again before the next call", async (t) => {
  const lab = await makeLab(t, [[call("c1", "edit")], [{ type: "text", text: "done" }]]);
  const edit: Tool = {
    name: "edit", description: "Changes the first module.", inputSchema: { type: "object" },
    run: async () => {
      await lab.store.writeModuleFile(lab.first.id, "a.md", "first text, changed\n");
      return "changed";
    },
  };
  const again = await lab.reopen([[call("c1", "edit")], [{ type: "text", text: "done" }]], { tools: [edit] });
  const session = await again.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await again.sessions.send(session.id, "change it");
  await again.sessions.whenIdle(session.id);

  const [one, two] = again.fake.requests;
  assert.deepEqual(one?.pieces, [
    { text: "first text\n", source: { id: lab.first.id, label: "First" } },
    { text: "second text\n", source: { id: lab.second.id, label: "Second" } },
  ]);
  assert.deepEqual(two?.pieces.map((p) => p.text), ["first text, changed\n", "second text\n"]);
  const calls = await again.sessions.listCalls(session.id);
  assert.notEqual(calls[0]?.pieces[0]?.sha256, calls[1]?.pieces[0]?.sha256);
  assert.equal(calls[1]?.pieces[1]?.sha256, calls[0]?.pieces[1]?.sha256);
  const second = await again.sessions.loadCall(session.id, 2);
  assert.deepEqual(second.pieceTexts, ["first text, changed\n", "second text\n"]);
  assert.equal(second.assembly.totals.pieces, 2);
});

test("assembly problems are kept with the call and published, and the turn goes on", async (t) => {
  const lab = await makeLab(t, [[{ type: "text", text: "fine" }]]);
  await lab.store.writeModuleFile(lab.first.id, "gone.md", "soon gone\n");
  await lab.store.addWire(lab.environmentId, { from: lab.first.id, to: lab.agentId, delivers: { kind: "files", files: ["gone.md"] } });
  await lab.store.deleteModuleFile(lab.first.id, "gone.md");
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "hi");
  await lab.sessions.whenIdle(session.id);
  const started = await lab.events.waitFor("call.started");
  assert.deepEqual(started.problems.map((p) => p.code), ["missing-file"]);
  assert.equal(started.totals.problems, 1);
  const record = await lab.sessions.loadCall(session.id, 1);
  assert.deepEqual(record.assembly.problems.map((p) => p.code), ["missing-file"]);
  assert.equal((await lab.sessions.loadSession(session.id)).session.state, "idle");
});

test("a tool round trip: the call is tagged with its provider and the result goes back", async (t) => {
  const lab = await makeLab(t, [
    [{ type: "thinking", text: "plan", signature: "sig-1" }, call("c1", "echo", { text: "hi" })],
    [{ type: "text", text: "It said hi." }],
  ], { tools: [echo] });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "use echo");
  await lab.sessions.whenIdle(session.id);
  const { messages } = await lab.sessions.loadSession(session.id);
  assert.deepEqual(messages[1], {
    role: "assistant",
    content: [
      { type: "thinking", text: "plan", provider: "fake", signature: "sig-1" },
      { type: "toolCall", id: "c1", name: "echo", input: { text: "hi" }, provider: "fake" },
    ],
  });
  assert.deepEqual(messages[2], { role: "user", content: [{ type: "toolResult", callId: "c1", content: [{ type: "text", text: "echo: hi" }] }] });
  assert.deepEqual(lab.fake.requests[1]?.messages, messages.slice(0, 3));
  assert.deepEqual(lab.fake.requests[0]?.tools, [{ name: "echo", description: echo.description, inputSchema: echo.inputSchema }]);
  const finished = await lab.events.waitFor("tool.finished");
  assert.equal(finished.index, 1);
  assert.equal(finished.preview, "echo: hi");
});

test("the calls of one step run side by side; results come back together in call order", async (t) => {
  const slowGate = gate();
  const started: string[] = [];
  const slow: Tool = { name: "slow", description: "", inputSchema: {}, run: async () => { started.push("slow"); await slowGate.promise; return "slow done"; } };
  const fast: Tool = { name: "fast", description: "", inputSchema: {}, run: () => { started.push("fast"); slowGate.open(); return Promise.resolve("fast done"); } };
  const broken: Tool = { name: "broken", description: "", inputSchema: {}, run: () => Promise.reject(new Error("it broke")) };
  const lab = await makeLab(t, [
    [call("a", "slow"), call("b", "fast"), call("c", "missing"), call("d", "broken")],
    [{ type: "text", text: "ok" }],
  ], { tools: [slow, fast, broken] });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "go");
  await lab.sessions.whenIdle(session.id);
  // fast ran while slow was still waiting (slow only finishes after fast opened its gate).
  assert.deepEqual(started, ["slow", "fast"]);
  const { messages } = await lab.sessions.loadSession(session.id);
  assert.equal(messages.length, 4);
  assert.deepEqual(messages[2]?.content, [
    { type: "toolResult", callId: "a", content: [{ type: "text", text: "slow done" }] },
    { type: "toolResult", callId: "b", content: [{ type: "text", text: "fast done" }] },
    { type: "toolResult", callId: "c", content: [{ type: "text", text: "ERROR: tool missing is not available here" }], isError: true },
    { type: "toolResult", callId: "d", content: [{ type: "text", text: "ERROR: it broke" }], isError: true },
  ]);
});

test("a message typed while tools run joins their results in the same user message", async (t) => {
  const release = gate();
  const wait: Tool = { name: "wait", description: "", inputSchema: {}, run: async () => { await release.promise; return "waited"; } };
  const lab = await makeLab(t, [[call("w", "wait")], [{ type: "text", text: "both seen" }]], { tools: [wait] });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "start");
  await lab.events.waitFor("tool.started");
  const queued = await lab.sessions.send(session.id, "also this");
  assert.equal(queued.queued, true);
  assert.equal(queued.session.queued.length, 1);
  release.open();
  await lab.sessions.whenIdle(session.id);
  const { messages, session: after } = await lab.sessions.loadSession(session.id);
  assert.deepEqual(messages[2]?.content, [
    { type: "toolResult", callId: "w", content: [{ type: "text", text: "waited" }] },
    { type: "text", text: "also this" },
  ]);
  assert.equal(after.queued.length, 0);
  assert.equal(after.title, "start");
  assert.equal(messages.length, 4);
});

test("a message typed during a plain answer becomes the next user message", async (t) => {
  const lab = await makeLab(t, [
    [{ type: "text", text: "one" }, { type: "wait", ms: 80 }],
    [{ type: "text", text: "two" }],
  ]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "first");
  await lab.events.waitFor("text.chunk");
  assert.equal((await lab.sessions.send(session.id, "second")).queued, true);
  await lab.sessions.whenIdle(session.id);
  const { messages } = await lab.sessions.loadSession(session.id);
  assert.deepEqual(messages.map((m) => [m.role, m.content[0]?.type === "text" ? m.content[0].text : ""]), [
    ["user", "first"], ["assistant", "one"], ["user", "second"], ["assistant", "two"],
  ]);
});

test("stop mid-answer keeps what was streamed and goes idle at once", async (t) => {
  const lab = await makeLab(t, [[{ type: "text", text: "partial" }, { type: "wait", ms: 10_000 }, { type: "text", text: "never" }]]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "talk");
  await lab.events.waitFor("text.chunk");
  const began = Date.now();
  const stopped = await lab.sessions.stop(session.id);
  assert.ok(Date.now() - began < 2000);
  assert.equal(stopped.state, "idle");
  const { messages } = await lab.sessions.loadSession(session.id);
  assert.deepEqual(messages[1], { role: "assistant", content: [{ type: "text", text: "partial" }] });
  const ended = await lab.events.waitFor("call.ended");
  assert.deepEqual(ended.outcome, { kind: "cut", why: "stop" });
});

test("stop while a tool runs answers it as stopped and ends the tool's signal", async (t) => {
  let sawAbort = false;
  const hang: Tool = {
    name: "hang", description: "", inputSchema: {},
    run: (_input, context) => new Promise((resolve) => {
      context.signal.addEventListener("abort", () => { sawAbort = true; resolve("ended early"); });
    }),
  };
  const lab = await makeLab(t, [[call("h", "hang")]], { tools: [hang] });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "hang");
  await lab.events.waitFor("tool.started");
  await lab.sessions.send(session.id, "queued meanwhile");
  await lab.sessions.stop(session.id);
  assert.ok(sawAbort);
  const { messages, session: after } = await lab.sessions.loadSession(session.id);
  assert.equal(after.state, "idle");
  assert.deepEqual(messages[2]?.content, [
    { type: "toolResult", callId: "h", content: [{ type: "text", text: STOPPED_TEXT }], isError: true },
    { type: "text", text: "queued meanwhile" },
  ]);
  assert.equal(lab.fake.requests.length, 1);
});

test("cancelling one tool call ends only that call", async (t) => {
  const hang: Tool = {
    name: "hang", description: "", inputSchema: {},
    run: (_input, context) => new Promise((resolve) => {
      context.signal.addEventListener("abort", () => resolve("cancelled, output so far: none"));
    }),
  };
  const lab = await makeLab(t, [[call("h", "hang"), call("e", "echo", { text: "x" })], [{ type: "text", text: "ok" }]], { tools: [hang, echo] });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "go");
  await lab.events.waitFor("tool.finished", (e) => e.callId === "e");
  assert.equal(lab.sessions.cancelTool(session.id, "h"), true);
  assert.equal(lab.sessions.cancelTool(session.id, "nothing"), false);
  await lab.sessions.whenIdle(session.id);
  const { messages } = await lab.sessions.loadSession(session.id);
  assert.deepEqual(messages[2]?.content.map((p) => p.type === "toolResult" ? p.content[0] : null), [
    { type: "text", text: "cancelled, output so far: none" }, { type: "text", text: "echo: x" },
  ]);
});

test("send now cuts the answer, drops it, and calls again with the words in the same user message", async (t) => {
  const lab = await makeLab(t, [
    [{ type: "text", text: "going the wrong way" }, { type: "wait", ms: 10_000 }],
    [{ type: "text", text: "corrected" }],
  ]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "do it");
  await lab.events.waitFor("text.chunk");
  const result = await lab.sessions.send(session.id, "no, this way", [], { now: true });
  assert.equal(result.queued, true);
  await lab.sessions.whenIdle(session.id);
  const { messages } = await lab.sessions.loadSession(session.id);
  assert.deepEqual(messages, [
    { role: "user", content: [{ type: "text", text: "do it" }, { type: "text", text: "no, this way" }] },
    { role: "assistant", content: [{ type: "text", text: "corrected" }] },
  ]);
  assert.deepEqual(lab.fake.requests[1]?.messages, messages.slice(0, 1));
  assert.deepEqual((await lab.events.waitFor("call.ended")).outcome, { kind: "cut", why: "now" });
  assert.equal((await lab.events.waitFor("message.updated")).index, 0);
});

test("send now also ends a wait before a retry", async (t) => {
  const lab = await makeLab(t, [
    [{ type: "error", message: "busy", retryable: true }],
    [{ type: "text", text: "back" }],
  ], { retryDelay: () => 60_000 });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "hi");
  await lab.events.waitFor("turn.waiting");
  await lab.sessions.send(session.id, "still there?", [], { now: true });
  await lab.sessions.whenIdle(session.id);
  const { messages } = await lab.sessions.loadSession(session.id);
  assert.deepEqual(messages[0]?.content, [{ type: "text", text: "hi" }, { type: "text", text: "still there?" }]);
  assert.equal(messages.length, 2);
});

test("a retryable error waits visibly, then tries again and succeeds", async (t) => {
  const lab = await makeLab(t, [
    [{ type: "text", text: "half" }, { type: "error", message: "the connection was lost", retryable: true }],
    [{ type: "error", message: "overloaded", retryable: true }],
    [{ type: "text", text: "whole answer" }],
  ], { retryDelay: (attempt) => attempt * 5 });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "hi");
  await lab.sessions.whenIdle(session.id);
  const waits = lab.events.ofType("turn.waiting");
  assert.deepEqual(waits.map((w) => [w.attempt, w.inMs, w.reason]), [[1, 5, "the connection was lost"], [2, 10, "overloaded"]]);
  assert.equal(waits[0]?.text, "Waiting: the connection was lost, trying again in 0 s");
  assert.ok(lab.events.ofType("session.changed").some((e) => e.summary.waiting?.reason === "overloaded"));
  const { messages, session: after } = await lab.sessions.loadSession(session.id);
  assert.equal(after.state, "idle");
  assert.equal(after.waiting, null);
  assert.deepEqual(messages[1], { role: "assistant", content: [{ type: "text", text: "whole answer" }] });
  assert.equal(lab.fake.requests.length, 3);
  assert.equal(after.calls, 3);
});

test("an error that is not retryable ends the turn with its message", async (t) => {
  const lab = await makeLab(t, [[{ type: "error", message: "Your key was refused (401).", retryable: false }]]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "hi");
  await lab.sessions.whenIdle(session.id);
  const after = (await lab.sessions.loadSession(session.id)).session;
  assert.equal(after.state, "error");
  assert.equal(after.error, "Your key was refused (401).");
  assert.equal((await lab.events.waitFor("turn.error")).message, "Your key was refused (401).");
  assert.equal(lab.fake.requests.length, 1);
});

test("a refusal ends the turn in error with the provider's own reason, without a retry", async (t) => {
  const lab = await makeLab(t, [[
    { type: "text", text: "I can't" },
    { type: "done", reason: "refused", refusal: { category: "cyber", explanation: "Looks like an attack.", raw: '{"category":"cyber"}' } },
  ]]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "hi");
  await lab.sessions.whenIdle(session.id);
  const view = await lab.sessions.loadSession(session.id);
  assert.equal(view.session.state, "error");
  assert.equal(view.session.error, 'Fake refused to answer. Its reason: cyber: Looks like an attack.\nExact details: {"category":"cyber"}');
  assert.deepEqual(view.messages[1], { role: "assistant", content: [{ type: "text", text: "I can't" }] });
  assert.equal(lab.fake.requests.length, 1);
  assert.equal(lab.events.ofType("turn.waiting").length, 0);
});

test("an unknown provider ends the turn in error before any call", async (t) => {
  const lab = await makeLab(t, []);
  await lab.store.setModuleSettings(lab.agentId, { provider: "nobody", model: "m", effort: "low" });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "hi");
  await lab.sessions.whenIdle(session.id);
  const after = (await lab.sessions.loadSession(session.id)).session;
  assert.equal(after.state, "error");
  assert.match(after.error ?? "", /provider "nobody"/);
  assert.equal(after.calls, 0);
});

test("a cut-off call is repaired before the next call; the repair goes in front of the new words", async (t) => {
  const hang: Tool = {
    name: "hang", description: "", inputSchema: {},
    run: (_input, context) => new Promise((resolve) => context.signal.addEventListener("abort", () => resolve("cut"))),
  };
  const lab = await makeLab(t, [[call("c1", "hang")]], { tools: [hang] });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "start");
  await lab.events.waitFor("tool.started");
  await lab.sessions.close(); // the app closes between the call and its result

  assert.equal((await lab.sessions.loadSession(session.id)).messages.length, 2);
  const again = await lab.reopen([[{ type: "text", text: "carrying on" }]], { tools: [hang] });
  // Not recovered: the session is just used again, so the repair happens before the next call.
  await again.sessions.send(session.id, "next");
  await again.sessions.whenIdle(session.id);
  const sent = again.fake.requests[0]?.messages;
  assert.deepEqual(sent?.at(-1), {
    role: "user",
    content: [
      { type: "toolResult", callId: "c1", content: [{ type: "text", text: INTERRUPTED_TEXT }], isError: true },
      { type: "text", text: "next" },
    ],
  });
  const { messages } = await again.sessions.loadSession(session.id);
  assert.deepEqual(messages.slice(0, 3), sent);
});

test("the call record keeps the pieces the sign-in route added, labelled, beside the module pieces", async (t) => {
  const route = { text: "billing line", source: { id: "signin-route", label: "Route (required by this sign-in route)" } };
  const lab = await makeLab(t, [
    [{ type: "routePieces", pieces: [route] }, { type: "text", text: "ok" }],
    [{ type: "text", text: "again" }],
  ]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "hi");
  await lab.sessions.whenIdle(session.id);
  await lab.sessions.send(session.id, "more");
  await lab.sessions.whenIdle(session.id);
  const one = await lab.sessions.loadCall(session.id, 1);
  assert.deepEqual(one.routePieces, [{ source: route.source, text: "billing line", size: 12 }]);
  assert.deepEqual(one.pieceTexts, ["first text\n", "second text\n"]);
  assert.deepEqual((await lab.sessions.loadCall(session.id, 2)).routePieces, []);
});

test("a send goes straight to running: no idle state is published between the send and the turn", async (t) => {
  const lab = await makeLab(t, [[{ type: "text", text: "one" }], [{ type: "error", message: "broken", retryable: false }], [{ type: "text", text: "two" }]]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  for (const words of ["first", "second", "third"]) {
    const from = lab.events.all.length;
    const sent = await lab.sessions.send(session.id, words);
    assert.equal(sent.session.state, "running");
    await lab.sessions.whenIdle(session.id);
    const states = lab.events.all.slice(from).flatMap((e) => (e.type === "session.changed" ? [e.summary.state] : []));
    const end = words === "second" ? "error" : "idle";
    assert.equal(states.at(-1), end);
    assert.deepEqual([...new Set(states.slice(0, -1))], ["running"], `${words}: ${states.join(", ")}`);
  }
});
