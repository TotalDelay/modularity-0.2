import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLab } from "./testing.ts";
import { RESTARTED_TEXT } from "./history.ts";
import { isSessionId } from "./ids.ts";
import { pieceHash } from "./files.ts";
import type { Tool } from "./types.ts";
import type { Message, ProviderRequest } from "../../providers/types.ts";

// A real one-pixel PNG: pictures are checked against the provider's limits before each call.
const PNG = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));

const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
const readJsonl = async (path: string) =>
  (await readFile(path, "utf8")).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as unknown);

test("the stored files hold exactly what was sent, call by call", async (t) => {
  const picture: Tool = {
    name: "picture", description: "Gives a picture.", inputSchema: { type: "object" },
    run: async () => {
      const path = join(lab.dataDir, "outside.png");
      await writeFile(path, PNG);
      return { content: [{ type: "text", text: "here it is" }, { type: "image", path, mediaType: "image/png" }] };
    },
  };
  const first = await makeLab(t, []);
  const lab = await first.reopen([
    [{ type: "thinking", text: "look" }, { type: "thinking", text: " closer", signature: "s" }, { type: "toolCall", id: "p1", name: "picture", input: {} }],
    [{ type: "text", text: "Seen both." }, { type: "usage", input: 5, cacheRead: 0, cacheWrite: 0, output: 2 }],
  ], { tools: [picture] });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "What is in this?", [{ data: PNG, mediaType: "image/png" }]);
  await lab.sessions.whenIdle(session.id);

  const folder = join(lab.dataDir, "sessions", session.id);
  assert.deepEqual((await readdir(folder)).sort(), ["calls", "draft.json", "images", "messages.jsonl", "meta.jsonl", "pieces", "session.json"]);
  const sessionJson = await readJson(join(folder, "session.json"));
  assert.equal(Object.keys(sessionJson)[0], "format");
  assert.equal(sessionJson.format, 1);
  const stored = await readJsonl(join(folder, "messages.jsonl")) as Message[];
  assert.equal(stored.length, 4);
  // Pictures are files of the session; messages point to them (relative to the session folder).
  assert.deepEqual(stored[0]?.content[0], { type: "image", path: "images/0001.png", mediaType: "image/png" });
  assert.deepEqual(await readFile(join(folder, "images/0001.png")), Buffer.from(PNG));
  const toolResult = stored[2]?.content[0];
  assert.ok(toolResult?.type === "toolResult");
  assert.deepEqual(toolResult.content[1], { type: "image", path: "images/0002.png", mediaType: "image/png" });
  assert.deepEqual(stored[1]?.content[0], { type: "thinking", text: "look closer", provider: "fake", signature: "s" });

  // Rebuild every request from the files alone and compare with what the provider received.
  const resolve = (message: Message): Message => JSON.parse(JSON.stringify(message), (key, value) =>
    key === "path" && typeof value === "string" ? join(folder, value) : value) as Message;
  const callFiles = (await readdir(join(folder, "calls"))).sort();
  assert.deepEqual(callFiles, ["0001.json", "0002.json"]);
  for (const [at, name] of callFiles.entries()) {
    const call = await readJson(join(folder, "calls", name));
    assert.equal(call.format, 1);
    const pieces = await Promise.all((call.pieces as { sha256: string; source: { id: string; label: string } }[]).map(async (piece) => {
      const text = await readFile(join(folder, "pieces", `${piece.sha256}.txt`), "utf8");
      assert.equal(pieceHash(text), piece.sha256);
      return { text, source: piece.source };
    }));
    const { count, lastParts } = call.messages as { count: number; lastParts: number };
    const messages = stored.slice(0, count).map(resolve);
    const last = messages.at(-1);
    if (last) last.content = last.content.slice(0, lastParts);
    const rebuilt: ProviderRequest = {
      model: call.model as string, effort: call.effort as string, pieces, messages, tools: call.tools as ProviderRequest["tools"],
    };
    assert.deepEqual(rebuilt, lab.fake.requests[at]);
  }
  const meta = await readJsonl(join(folder, "meta.jsonl")) as Record<string, unknown>[];
  assert.deepEqual(meta.map((line) => [line.format, line.index, line.from]), [[1, 0, "user"], [1, 1, "model"], [1, 2, "tools"], [1, 3, "model"]]);
  assert.ok(meta.every((line) => typeof line.at === "number"));
  const second = await readJson(join(folder, "calls", "0002.json"));
  assert.deepEqual(second.usage, { input: 5, cacheRead: 0, cacheWrite: 0, output: 2 });
  assert.equal(lab.sessions.sessionFile(session.id, "images/0001.png"), join(folder, "images/0001.png"));
  assert.throws(() => lab.sessions.sessionFile(session.id, "../other"), /not a file of this session/);
});

test("a session left running carries on at start; one that had answered goes idle", async (t) => {
  const hang: Tool = {
    name: "hang", description: "", inputSchema: {},
    run: (_input, context) => new Promise((resolve) => context.signal.addEventListener("abort", () => resolve("cut"))),
  };
  const lab = await makeLab(t, [[{ type: "toolCall", id: "h1", name: "hang", input: {} }]], { tools: [hang] });
  const cut = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(cut.id, "work");
  await lab.events.waitFor("tool.started");
  const answered = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.close();

  // The second session: left "running" by hand after a plain answer.
  const folder = join(lab.dataDir, "sessions", answered.id);
  const json = await readJson(join(folder, "session.json"));
  await writeFile(join(folder, "session.json"), JSON.stringify({ ...json, state: "running" }));
  await writeFile(join(folder, "messages.jsonl"), [
    JSON.stringify({ role: "user", content: [{ type: "text", text: "hi" }] }),
    JSON.stringify({ role: "assistant", content: [{ type: "text", text: "hello" }] }), ""].join("\n"));

  const again = await lab.reopen([[{ type: "text", text: "carried on" }]], { tools: [hang] });
  const report = await again.sessions.recover();
  assert.deepEqual(report.resumed, [cut.id]);
  assert.deepEqual(report.settled, [answered.id]);
  assert.deepEqual(report.problems, []);
  await again.sessions.whenIdle(cut.id);
  const view = await again.sessions.loadSession(cut.id);
  assert.equal(view.session.state, "idle");
  assert.deepEqual(view.messages.slice(2), [
    { role: "user", content: [{ type: "toolResult", callId: "h1", content: [{ type: "text", text: RESTARTED_TEXT }], isError: true }] },
    { role: "assistant", content: [{ type: "text", text: "carried on" }] },
  ]);
  assert.equal(view.meta[2]?.from, "recovery");
  assert.equal((await again.sessions.loadSession(answered.id)).session.state, "idle");
  assert.equal(again.fake.requests.length, 1);
});

test("titles: the first message names a new session; the user's name always wins", async (t) => {
  const lab = await makeLab(t, [[{ type: "text", text: "a" }], [{ type: "text", text: "b" }], [{ type: "text", text: "c" }]]);
  const long = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  assert.equal(long.title, "New session");
  await lab.sessions.send(long.id, `${"word ".repeat(30)}end`);
  await lab.sessions.whenIdle(long.id);
  const titled = (await lab.sessions.loadSession(long.id)).session.title;
  assert.equal(titled, "word ".repeat(13) + "word");
  assert.ok(titled.length <= 70);

  const named = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  const renamed = await lab.sessions.renameSession(named.id, "  My   own name  ");
  assert.equal(renamed.title, "My own name");
  await lab.sessions.send(named.id, "this must not rename it");
  await lab.sessions.whenIdle(named.id);
  assert.equal((await lab.sessions.loadSession(named.id)).session.title, "My own name");
  assert.equal((await lab.sessions.renameSession(named.id, "x".repeat(200))).title.length, 120);
  await assert.rejects(lab.sessions.renameSession(named.id, "   "), /needs a name/);

  const given = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId, title: "Given" });
  assert.equal(given.titleFromUser, true);
});

test("drafts are kept per session; the user's message clears it, the app's does not", async (t) => {
  const lab = await makeLab(t, [[{ type: "text", text: "a" }], [{ type: "text", text: "b" }]]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  assert.equal(await lab.sessions.getDraft(session.id), "");
  await lab.sessions.setDraft(session.id, "half typed");
  assert.equal(await lab.sessions.getDraft(session.id), "half typed");
  assert.equal((await lab.events.waitFor("session.draft")).text, "half typed");
  await lab.sessions.send(session.id, "a notice from the app", [], { from: "app" });
  await lab.sessions.whenIdle(session.id);
  assert.equal(await lab.sessions.getDraft(session.id), "half typed");
  assert.equal((await lab.sessions.loadSession(session.id)).session.title, "New session");
  await lab.sessions.send(session.id, "mine");
  await lab.sessions.whenIdle(session.id);
  const view = await lab.sessions.loadSession(session.id);
  assert.equal(view.draft, "");
  assert.deepEqual(view.meta.map((m) => m.from), ["app", "model", "user", "model"]);
});

test("create, list and load: sessions belong to one agent of one environment", async (t) => {
  const lab = await makeLab(t, []);
  const other = await lab.store.createEnvironment({ name: "Other" });
  const otherAgent = await lab.store.createModule(other.id, { kind: "agent", label: "B", settings: { provider: "fake", model: "m", effort: "low" } });
  const a = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  const b = await lab.sessions.createSession({ environmentId: other.id, agentModuleId: otherAgent.id });
  assert.ok(isSessionId(a.id) && isSessionId(b.id));
  assert.equal((await lab.events.waitFor("session.created")).summary.id, a.id);

  await assert.rejects(lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.first.id }), /context module/);
  await assert.rejects(lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: otherAgent.id }), /not in that environment/);
  await assert.rejects(lab.sessions.loadSession("ses_000000000000"), /no session/);
  await assert.rejects(lab.sessions.loadSession("../../etc"), /not a session id/);
  await assert.rejects(lab.sessions.send(a.id, "   "), /empty message/);

  const all = await lab.sessions.listSessions();
  assert.deepEqual(all.sessions.map((s) => s.id).sort(), [a.id, b.id].sort());
  assert.deepEqual((await lab.sessions.listSessions(other.id)).sessions.map((s) => s.id), [b.id]);

  // A fresh instance reads them from disk; a broken folder is reported, not hidden.
  const again = await lab.reopen([]);
  await writeFile(join(lab.dataDir, "sessions", "notes.txt"), "not a session");
  const broken = join(lab.dataDir, "sessions", "ses_zzzzzzzzzzzz");
  await mkdir(broken);
  await writeFile(join(broken, "session.json"), "{ not json");
  const listed = await again.sessions.listSessions();
  assert.equal(listed.sessions.length, 2);
  assert.equal(listed.problems.length, 1);
  assert.match(listed.problems[0]?.message ?? "", /not valid JSON/);
  const loaded = await again.sessions.loadSession(a.id);
  assert.equal(loaded.session.agentModuleId, lab.agentId);
  assert.deepEqual(loaded.messages, []);
});

test("a session file of a newer format is refused, not read", async (t) => {
  const lab = await makeLab(t, []);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  const path = join(lab.dataDir, "sessions", session.id, "session.json");
  await writeFile(path, JSON.stringify({ ...(await readJson(path)), format: 99 }));
  const again = await lab.reopen([]);
  await assert.rejects(again.sessions.loadSession(session.id), /format 99/);
});
