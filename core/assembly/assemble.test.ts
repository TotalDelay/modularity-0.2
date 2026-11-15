import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../storage/store.ts";
import type { Store } from "../storage/store.ts";
import { StorageError } from "../storage/errors.ts";
import type { ModuleRecord } from "../storage/types.ts";
import { assembleContext } from "./assemble.ts";
import { cutLines } from "./lines.ts";
import type { AssemblyProblemCode, ContextAssembly } from "./types.ts";

async function tempFolder(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "modularity-assembly-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

async function setUp(t: { after: (fn: () => Promise<void>) => void }) {
  const store = await openStore(await tempFolder(t));
  const env = await store.createEnvironment({ name: "Lab" });
  const agent = await store.createModule(env.id, { kind: "agent", label: "Agent", settings: { provider: "fake", model: "m", effort: "low" } });
  const context = (label: string) => store.createModule(env.id, { kind: "context", label });
  return { store, env, agent, context };
}

/** The files/ folder of a module on disk, for changes made by hand behind the store's back. */
async function filesFolder(store: Store, module: ModuleRecord): Promise<string> {
  const env = await store.loadEnvironment(module.environmentId);
  const fresh = await store.loadModule(module.id);
  return join(store.dataDir, "environments", env.folder, "modules", fresh.folder, "files");
}

/**
 * The pieces list and the report describe exactly the same things in the same order, and every piece's
 * text is exactly what its report line says it is, read again from the file.
 */
async function assertAgreement(store: Store, result: ContextAssembly): Promise<void> {
  const { pieces, report } = result;
  const lines = report.wires.flatMap((wire) => wire.pieces.map((piece) => ({ wire, piece })));
  assert.equal(lines.length, pieces.length);
  assert.equal(report.totals.pieces, pieces.length);
  assert.equal(report.totals.wires, report.wires.length);
  assert.deepEqual(report.problems, report.wires.flatMap((wire) => wire.problems));
  assert.equal(report.totals.problems, report.problems.length);
  let characters = 0;
  let tokens = 0;
  for (const [index, { wire, piece: line }] of lines.entries()) {
    const piece = pieces[index];
    assert.ok(piece);
    assert.equal(line.index, index);
    assert.ok(wire.source.found);
    assert.equal(piece.source.id, wire.source.id);
    assert.equal(piece.source.label, wire.source.label);
    assert.deepEqual(Object.keys(piece.source).sort(), ["id", "label"]);
    assert.equal(piece.cachePin, undefined);
    assert.equal(line.cachePin, null);
    assert.equal(line.characters, [...piece.text].length);
    assert.equal(line.estimatedTokens, Math.ceil(line.characters / 4));
    const file = await store.readModuleFile(piece.source.id, line.path);
    const expected = line.lines ? cutLines(file, line.lines.from, line.lines.to).text : file;
    assert.equal(piece.text, expected);
    characters += line.characters;
    tokens += line.estimatedTokens;
  }
  assert.equal(report.totals.characters, characters);
  assert.equal(report.totals.estimatedTokens, tokens);
}

function codes(result: ContextAssembly): AssemblyProblemCode[] {
  return result.report.problems.map((problem) => problem.code);
}

test("an agent with no wires gets no pieces and no problems", async (t) => {
  const { store, env, agent } = await setUp(t);
  const result = await assembleContext(store, env.id, agent.id);
  assert.deepEqual(result.pieces, []);
  assert.deepEqual(result.report.wires, []);
  assert.deepEqual(result.report.problems, []);
  assert.deepEqual(result.report.totals, { wires: 0, pieces: 0, characters: 0, estimatedTokens: 0, problems: 0, pins: 1, pinProblems: 1 });
  assert.deepEqual(result.report.agent, { id: agent.id, label: "Agent" });
  assert.match(result.report.tokenEstimate, /estimate/i);
});

test("pieces follow the wire positions; whole = sorted by path, files = as named, lines = that range", async (t) => {
  const { store, env, agent, context } = await setUp(t);
  const rules = await context("Rules");
  const notes = await context("Notes");
  await store.writeModuleFile(rules.id, "b.md", "B rules\n");
  await store.writeModuleFile(rules.id, "a.md", "A rules\n");
  await store.writeModuleFile(rules.id, "sub/c.md", "C rules");
  await store.writeModuleFile(notes.id, "one.md", "1\n2\n3\n4\n");
  await store.writeModuleFile(notes.id, "two.md", "two");

  const whole = await store.addWire(env.id, { from: rules.id, to: agent.id, delivers: { kind: "whole" } });
  const files = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "files", files: ["two.md", "one.md"] } });
  const lines = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "lines", file: "one.md", from: 2, to: 3 }, position: 0 });

  const result = await assembleContext(store, env.id, agent.id);
  assert.deepEqual(result.pieces, [
    { text: "2\n3\n", source: { id: notes.id, label: "Notes" } },
    { text: "A rules\n", source: { id: rules.id, label: "Rules" } },
    { text: "B rules\n", source: { id: rules.id, label: "Rules" } },
    { text: "C rules", source: { id: rules.id, label: "Rules" } },
    { text: "two", source: { id: notes.id, label: "Notes" } },
    { text: "1\n2\n3\n4\n", source: { id: notes.id, label: "Notes" } },
  ]);
  const { report } = result;
  assert.deepEqual(report.wires.map((wire) => wire.wireId), [lines.id, whole.id, files.id]);
  assert.deepEqual(report.wires.map((wire) => wire.position), [0, 1, 2]);
  assert.deepEqual(report.wires.map((wire) => wire.delivers.kind), ["lines", "whole", "files"]);
  assert.deepEqual(report.wires[0]?.source, { found: true, id: notes.id, label: "Notes", kind: "context" });
  assert.deepEqual(report.wires.map((wire) => wire.pieces.map((piece) => piece.path)),
    [["one.md"], ["a.md", "b.md", "sub/c.md"], ["two.md", "one.md"]]);
  assert.deepEqual(report.wires[0]?.pieces[0]?.lines, { from: 2, to: 3 });
  assert.equal(report.wires[1]?.pieces[0]?.lines, null);
  assert.deepEqual(report.problems, []);
  assert.equal(report.totals.characters, 4 + 8 + 8 + 7 + 3 + 8);
  await assertAgreement(store, result);

  // Moving a wire changes the order on the next call; nothing is remembered from the last one.
  await store.moveWire(lines.id, 2);
  const again = await assembleContext(store, env.id, agent.id);
  assert.deepEqual(again.report.wires.map((wire) => wire.wireId), [whole.id, files.id, lines.id]);
  assert.equal(again.pieces.at(-1)?.text, "2\n3\n");
  await assertAgreement(store, again);
});

test("text is exactly the file's: trailing newlines, CRLF, a byte order mark, spaces and wide characters untouched", async (t) => {
  const { store, env, agent, context } = await setUp(t);
  const raw = await context("Raw");
  const folder = await filesFolder(store, raw);
  const texts: Record<string, string> = {
    "crlf.txt": "first\r\nsecond\r\n\r\n",
    "bom.txt": "\uFEFFwith a mark\n",
    "trailing.txt": "ends with blank lines\n\n\n",
    "no-ending.txt": "no newline at the end",
    "spaces.txt": "  \t  \n",
    "wide.txt": "emoji 😀 and accents čćž\n",
    "mixed.txt": "a\r\nb\nc\rd\n",
  };
  // Written by hand, byte for byte, so nothing on the way can tidy them.
  for (const [name, text] of Object.entries(texts)) await writeFile(join(folder, name), Buffer.from(text, "utf8"));
  await store.addWire(env.id, { from: raw.id, to: agent.id, delivers: { kind: "whole" } });
  await store.addWire(env.id, { from: raw.id, to: agent.id, delivers: { kind: "lines", file: "crlf.txt", from: 2, to: 3 } });
  await store.addWire(env.id, { from: raw.id, to: agent.id, delivers: { kind: "lines", file: "mixed.txt", from: 1, to: 2 } });

  const result = await assembleContext(store, env.id, agent.id);
  const sorted = Object.keys(texts).sort();
  assert.deepEqual(result.pieces.slice(0, sorted.length).map((piece) => piece.text), sorted.map((name) => texts[name]));
  for (const [index, name] of sorted.entries()) {
    assert.ok(Buffer.from(result.pieces[index]?.text ?? "", "utf8").equals(await readFile(join(folder, name))));
  }
  assert.equal(result.pieces[sorted.length]?.text, "second\r\n\r\n");
  assert.equal(result.pieces[sorted.length + 1]?.text, "a\r\nb\n");
  const wide = result.report.wires[0]?.pieces.find((piece) => piece.path === "wide.txt");
  assert.equal(wide?.characters, [..."emoji 😀 and accents čćž\n"].length);
  assert.deepEqual(result.report.problems, []);
  await assertAgreement(store, result);
});

test("a line range past the end sends the lines that exist and says so", async (t) => {
  const { store, env, agent, context } = await setUp(t);
  const notes = await context("Notes");
  await store.writeModuleFile(notes.id, "three.md", "a\nb\nc\n");
  const partly = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "lines", file: "three.md", from: 2, to: 9 } });
  const wholly = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "lines", file: "three.md", from: 5, to: 6 } });
  const exact = await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "lines", file: "three.md", from: 3, to: 3 } });

  const result = await assembleContext(store, env.id, agent.id);
  assert.deepEqual(result.pieces.map((piece) => piece.text), ["b\nc\n", "c\n"]);
  assert.deepEqual(result.report.wires.map((wire) => wire.pieces.map((piece) => piece.lines)),
    [[{ from: 2, to: 3 }], [], [{ from: 3, to: 3 }]]);
  assert.deepEqual(result.report.problems.map((problem) => [problem.wireId, problem.code, problem.path]), [
    [partly.id, "lines-beyond-end", "three.md"],
    [wholly.id, "lines-beyond-end", "three.md"],
  ]);
  assert.match(result.report.problems[0]?.message ?? "", /has 3 lines; lines 2 to 3 are sent/);
  assert.match(result.report.problems[1]?.message ?? "", /has 3 lines; no lines are sent/);
  assert.deepEqual(result.report.wires[2]?.problems, []);
  assert.equal(result.report.wires[2]?.wireId, exact.id);
  await assertAgreement(store, result);
});

test("every problem is reported against its wire while the rest is still assembled", async (t) => {
  const { store, env, agent, context } = await setUp(t);
  const good = await context("Good");
  const gone = await context("Gone");
  const broken = await context("Broken");
  const empty = await context("Empty");
  const sparse = await context("Sparse");
  const other = await store.createModule(env.id, { kind: "agent", label: "Helper", settings: { provider: "fake", model: "m", effort: "low" } });
  await store.writeModuleFile(good.id, "keep.md", "kept\n");
  await store.writeModuleFile(good.id, "lost.md", "will be deleted\n");
  await store.writeModuleFile(good.id, "blank.md", "");
  await store.writeModuleFile(good.id, "dir", "becomes a folder");
  await store.writeModuleFile(gone.id, "x.md", "x");
  await store.writeModuleFile(broken.id, "y.md", "y");
  await store.writeModuleFile(sparse.id, "blank.md", "");

  // The broken module comes first: once the store re-reads the data folder (as a missing module makes it
  // do), a module whose module.json is broken drops out of the index and shows as missing instead.
  const wires = [
    await store.addWire(env.id, { from: broken.id, to: agent.id, delivers: { kind: "whole" } }),
    await store.addWire(env.id, { from: gone.id, to: agent.id, delivers: { kind: "whole" } }),
    await store.addWire(env.id, { from: good.id, to: agent.id, delivers: { kind: "files", files: ["lost.md", "keep.md", "blank.md", "dir"] } }),
    await store.addWire(env.id, { from: other.id, to: agent.id, delivers: { kind: "whole" } }),
    await store.addWire(env.id, { from: empty.id, to: agent.id, delivers: { kind: "whole" } }),
    await store.addWire(env.id, { from: good.id, to: agent.id, delivers: { kind: "lines", file: "lost.md", from: 1, to: 1 } }),
    await store.addWire(env.id, { from: sparse.id, to: agent.id, delivers: { kind: "lines", file: "blank.md", from: 1, to: 2 } }),
    await store.addWire(env.id, { from: sparse.id, to: agent.id, delivers: { kind: "whole" } }),
  ];
  // Changes by hand behind the store's back, the way files go missing or break in real life.
  const goneFolder = join(await filesFolder(store, gone), "..");
  const brokenFolder = join(await filesFolder(store, broken), "..");
  const goodFiles = await filesFolder(store, good);
  await rm(goneFolder, { recursive: true });
  await writeFile(join(brokenFolder, "module.json"), "{ not json");
  await store.deleteModuleFile(good.id, "lost.md");
  await rm(join(goodFiles, "dir"));
  await mkdir(join(goodFiles, "dir"));

  const result = await assembleContext(store, env.id, agent.id);
  assert.deepEqual(result.pieces, [{ text: "kept\n", source: { id: good.id, label: "Good" } }]);
  assert.deepEqual(result.report.problems.map((problem) => [problem.wireId, problem.code, problem.path]), [
    [wires[0]?.id, "unreadable-module", null],
    [wires[1]?.id, "missing-module", null],
    [wires[2]?.id, "missing-file", "lost.md"],
    [wires[2]?.id, "empty-file", "blank.md"],
    [wires[2]?.id, "unreadable-file", "dir"],
    [wires[3]?.id, "agent-source", null],
    [wires[4]?.id, "no-files", null],
    [wires[5]?.id, "missing-file", "lost.md"],
    [wires[6]?.id, "empty-file", "blank.md"],
    [wires[7]?.id, "empty-file", "blank.md"],
  ]);
  for (const problem of result.report.problems) {
    assert.ok(problem.message.length > 20, problem.message);
    assert.doesNotMatch(problem.message, /undefined|\[object/);
  }
  assert.deepEqual(result.report.wires[0]?.source, { found: false, id: broken.id });
  assert.deepEqual(result.report.wires[1]?.source, { found: false, id: gone.id });
  assert.match(result.report.problems[0]?.message ?? "", /cannot be read.*module file/);
  assert.deepEqual(result.report.wires[3]?.source, { found: true, id: other.id, label: "Helper", kind: "agent" });
  assert.equal(result.report.wires.length, wires.length);
  assert.deepEqual(codes(result).length, result.report.totals.problems);
  await assertAgreement(store, result);

  // On the next call the broken module is out of the index: still reported, now as missing.
  const next = await assembleContext(store, env.id, agent.id);
  assert.deepEqual(codes(next).slice(0, 2), ["missing-module", "missing-module"]);
  assert.deepEqual(next.pieces, result.pieces);
});

test("context is assembled only for agent modules, and only for ones that exist", async (t) => {
  const { store, env, context } = await setUp(t);
  const notes = await context("Notes");
  await assert.rejects(assembleContext(store, env.id, notes.id), (error) => error instanceof StorageError && error.code === "invalid");
  const missing = notes.id.replace(/.$/, (last) => (last === "a" ? "b" : "a"));
  await assert.rejects(assembleContext(store, env.id, missing), (error) => error instanceof StorageError && error.code === "not-found");
});

test("assembling changes nothing on disk", async (t) => {
  const { store, env, agent, context } = await setUp(t);
  const notes = await context("Notes");
  await store.writeModuleFile(notes.id, "a.md", "a\nb\n");
  await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "whole" } });
  await store.addWire(env.id, { from: notes.id, to: agent.id, delivers: { kind: "lines", file: "a.md", from: 2, to: 5 } });
  const before = await snapshot(store.dataDir);
  await assembleContext(store, env.id, agent.id);
  await assembleContext(store, env.id, agent.id);
  assert.deepEqual(await snapshot(store.dataDir), before);

  // Read fresh each time: a change to a file shows on the very next call.
  await store.writeModuleFile(notes.id, "a.md", "changed\n");
  const after = await assembleContext(store, env.id, agent.id);
  assert.equal(after.pieces[0]?.text, "changed\n");
});

/** Every path under a folder with its size, change time and content. */
async function snapshot(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const info = await stat(path);
    const content = entry.isFile() ? (await readFile(path)).toString("base64") : "folder";
    out.push(`${path} ${info.size} ${info.mtimeMs} ${content}`);
  }
  return out.sort();
}
