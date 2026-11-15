// Walks the whole path of the Context logic view in a headless browser with real pointer events,
// on a test instance (its own temp data folder and port), checking the page and the stored data
// at each step and the page's console for errors. Screenshots go to <folder>/shots/.
//
//   node ui/testing/walk-context-view.ts [--keep]     (about a minute; needs /usr/bin/chromium or google-chrome-stable)
//
// --keep leaves the test instance running at the end (to look at it on the test screen) and prints
// its address, data folder and pid; stop it with `kill <pid>` and remove the folder afterwards.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, sleep } from "./browser.ts";
import type { Page } from "./browser.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const keep = process.argv.includes("--keep");
// Test data stays out of /tmp (docs/CARRY-OVER.md X8).
const folder = fs.mkdtempSync(path.join(os.homedir(), ".cache", "modularity-tests-"));
const dataDir = path.join(folder, "data");
const shots = path.join(folder, "shots");
fs.mkdirSync(dataDir, { recursive: true });

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

let server: ChildProcess | null = null;
const running = (): ChildProcess | null => server;
const logFile = path.join(folder, "instance.log");
/** Starts the instance; its output goes to instance.log (so it can keep running after this script with --keep). */
async function startServer(port: number): Promise<string> {
  const log = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [path.join(REPO, "server/main.ts"), "--data", dataDir, "--port", String(port)], { stdio: ["ignore", log, log], detached: true });
  fs.closeSync(log);
  server = child;
  const address = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`The test instance ended (${child.exitCode}): ${fs.readFileSync(logFile, "utf8")}`);
    const answer = await fetch(`${address}/health`).then((response) => response.ok, () => false);
    if (answer) return address;
    if (Date.now() > deadline) throw new Error(`The test instance did not start: ${fs.readFileSync(logFile, "utf8")}`);
    await sleep(100);
  }
}
async function stopServer(): Promise<void> {
  const child = running();
  if (!child || child.exitCode !== null) return;
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await ended;
}

const port = await freePort();
const url = await startServer(port);
async function call<T = Record<string, any>>(method: string, address: string, body?: unknown): Promise<T> {
  const response = await fetch(url + address, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${address}: ${response.status} ${JSON.stringify(data)}`);
  return data as T;
}

const browser = await launchBrowser({ folder });
const pages: { name: string; page: Page }[] = [];
let shotNumber = 0;
async function step(name: string, work: () => Promise<void>, allowProblems?: RegExp): Promise<void> {
  process.stdout.write(`- ${name} … `);
  await work();
  for (const { name: pageName, page } of pages) {
    const problems = page.takeProblems().filter((problem) => !(allowProblems && allowProblems.test(problem)));
    assert.deepEqual(problems, [], `page ${pageName} had console problems during "${name}"`);
  }
  const file = path.join(shots, `${String(++shotNumber).padStart(2, "0")}-${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.png`);
  await pages[0]!.page.shot(file);
  console.log("ok");
}

const text = (page: Page, selector: string) => page.eval<string>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ""`);
const texts = (page: Page, selector: string) => page.eval<string[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent)`);
const inWorld = async (page: Page, x: number, y: number) => {
  const world = await page.rect(".cx-world");
  return { x: world.left + x, y: world.top + y };
};

let environmentId = "";
let notes = "";
let writer = "";
const plan = "Goal: a short story\nStep one: outline\nStep two: draft\nStep three: edit\nStep four: polish\n";
const basics = "Write plainly.\nNo filler.\n";

try {
  const a = await browser.newPage(url);
  pages.push({ name: "A", page: a });

  await step("empty state, create the first environment", async () => {
    await a.waitFor("document.querySelector('[data-test=first-environment-name]')", "the empty state");
    await a.click("[data-test=first-environment-name]");
    await a.type("Writing");
    await a.click("[data-test=create-first-environment]");
    await a.waitFor("document.querySelector('.cx-world')", "the canvas");
    assert.equal(await text(a, ".eb-name"), "Writing");
    environmentId = (await call<{ environments: { id: string }[] }>("GET", "/environments")).environments[0]!.id;
  });

  const addModule = async (kind: "Agent" | "Context", x: number, y: number, label: string) => {
    await a.click(await inWorld(a, x, y));
    await a.click("[data-test=add-module]");
    await a.click(`.bm-row[data-label=${kind}]`);
    await a.waitFor("document.activeElement?.dataset.test === 'rename'", "the new module's label to be open for typing");
    await a.type(label);
    await a.key("Enter");
    await a.waitFor(`[...document.querySelectorAll('.cx-title')].some((e) => e.textContent === ${JSON.stringify(label)} && !e.hidden)`, `the module ${label}`);
    const { modules } = await call<{ modules: { id: string; label: string }[] }>("GET", `/environments/${environmentId}`);
    return modules.find((module) => module.label === label)!.id;
  };

  await step("add a context and an agent where clicked, label typed at once", async () => {
    notes = await addModule("Context", 76, 76, "Notes");
    writer = await addModule("Agent", 1240, 76, "Writer");
    const { positions } = await call<{ positions: Record<string, { x: number; y: number }> }>("GET", `/environments/${environmentId}/layout/context`);
    assert.deepEqual(positions[notes], { x: 64, y: 64 });
    assert.deepEqual(positions[writer], { x: 1232, y: 64 });
  });

  await step("agent fields: provider, model, effort only", async () => {
    for (const [field, value] of [["provider", "claude"], ["model", "claude-sonnet-5"], ["effort", "high"]] as const) {
      await a.click(`[data-module=${writer}] [data-field=${field}]`);
      await a.type(value);
      await a.key("Enter");
    }
    await sleep(300);
    const { module } = await call("GET", `/modules/${writer}`);
    assert.deepEqual(module.settings, { provider: "claude", model: "claude-sonnet-5", effort: "high" });
    assert.equal(await a.eval(`document.querySelectorAll('[data-module=${writer}] textarea').length`), 0, "no prompt field on an agent");
  });

  const writeFile = async (name: string, content: string) => {
    await a.click(`[data-module=${notes}] [data-test=add-file]`);
    await a.type(name);
    await a.key("Enter");
    await a.waitFor(`document.querySelector('.cx-editor[data-path="${name}"] [data-test=file-text]:not(:disabled)')`, `the editor of ${name}`);
    await a.click(`.cx-editor[data-path="${name}"] [data-test=file-text]`);
    await a.type(content);
    await a.waitFor(`!document.querySelector('.cx-editor[data-path="${name}"] .cx-ed-mark').hidden`, "the unsaved mark");
    await a.ctrl("s");
    await a.waitFor(`document.querySelector('.cx-editor[data-path="${name}"] .cx-ed-mark').hidden`, "the save");
    assert.equal((await call("GET", `/modules/${notes}/file?path=${encodeURIComponent(name)}`)).text, content);
  };

  await step("open the context module, add two files, write and save with Ctrl+S", async () => {
    await a.click(`[data-module=${notes}] [data-test=open-module]`);
    await writeFile("plan.md", plan);
    await writeFile("rules/basics.md", basics);
    assert.equal(await a.eval(`document.querySelector('.cx-ed-gutter').textContent.split('\\n').length`), 3, "line numbers");
  });

  await step("wire the whole module and one file", async () => {
    await a.drag(`[data-module=${notes}] [data-test=module-port]`, `[data-module=${writer}] .cx-fields`);
    await a.waitFor("document.querySelectorAll('.cx-wire-label').length === 1", "the first wire");
    await a.drag(`[data-module=${notes}] .cx-file[data-path="rules/basics.md"]`, `[data-module=${writer}] .cx-fields`);
    await a.waitFor("document.querySelectorAll('.cx-wire-label').length === 2", "the second wire");
  });

  await step("select lines in the open file and wire exactly those", async () => {
    await a.click(`[data-module=${notes}] .cx-file[data-path="plan.md"]`);
    await a.waitFor(`document.querySelector('.cx-editor[data-path="plan.md"] [data-test=file-text]:not(:disabled)')`, "plan.md open");
    const area = await a.rect(".cx-editor [data-test=file-text]");
    const lineY = (line: number) => area.top + 8 + 20 * (line - 1) + 10;
    await a.drag({ x: area.left + 14, y: lineY(2) }, { x: area.left + 13, y: lineY(4) }, { steps: 6 });
    await a.waitFor("!document.querySelector('[data-test=lines-handle]').hidden", "the lines handle");
    assert.equal(await text(a, "[data-test=lines-handle]"), "Lines 2–3 ⇢");
    await a.drag("[data-test=lines-handle]", `[data-module=${writer}] .cx-fields`);
    await a.waitFor("document.querySelectorAll('.cx-wire-label').length === 3", "the third wire");
    const { wires } = await call("GET", `/environments/${environmentId}/wires-into/${writer}`);
    assert.deepEqual(wires.map((wire: { delivers: unknown }) => wire.delivers), [
      { kind: "whole" }, { kind: "files", files: ["rules/basics.md"] }, { kind: "lines", file: "plan.md", from: 2, to: 3 },
    ]);
    const labels = await texts(a, ".cx-wire-label .cx-wl-what");
    assert.deepEqual([...labels].sort(), ["1 · whole module, 2 files", "2 · rules/basics.md", "3 · plan.md lines 2–3"]);
    for (const detail of await texts(a, ".cx-wire-label .cx-wl-detail")) assert.match(detail, /^[\d,]+ chars? · [\d,]+ tokens? est\.$/);
    const sizes = await texts(a, ".cx-wire-label .cx-wl-detail");
    assert.ok(sizes.includes("34 chars · 9 tokens est."), `the lines wire's size (${sizes.join(" | ")})`);
  });

  await step("a wire's label opens exactly what it delivers", async () => {
    const wires = (await call("GET", `/environments/${environmentId}/wires-into/${writer}`)).wires;
    await a.click(`.cx-wire-label[data-wire=${wires[2].id}]`);
    await a.waitFor("document.querySelector('[data-test=wire-text]')", "the wire's text");
    assert.deepEqual(await texts(a, "[data-test=wire-text] .cx-piece-text"), ["Step one: outline\nStep two: draft\n"]);
  });

  await step("What it gets: the complete context in order", async () => {
    await a.click("[data-test=close-wire-text]");
    await a.click(`[data-module=${writer}] [data-test=what-it-gets]`);
    await a.waitFor("document.querySelectorAll('[data-test=gets-panel] .cx-piece-text').length === 4", "four pieces");
    const assembly = await call("GET", `/environments/${environmentId}/assembly/${writer}`);
    assert.deepEqual(await texts(a, "[data-test=gets-panel] .cx-piece-text"), assembly.pieces.map((piece: { text: string }) => piece.text));
    const t = assembly.report.totals;
    assert.equal(await text(a, "[data-test=gets-totals]"), `3 wires · 4 pieces · ${t.characters} chars · ${t.estimatedTokens} tokens est.`);
  });

  await step("reorder by dragging a group in What it gets", async () => {
    const heads = await a.eval<{ x: number; y: number }[]>(`[...document.querySelectorAll('[data-test=gets-panel] .cx-group-head')].map((e) => { const r = e.getBoundingClientRect(); return { x: r.left + 60, y: r.top + r.height / 2 }; })`);
    await a.drag(heads[2]!, { x: heads[0]!.x, y: heads[0]!.y - 12 });
    await a.waitFor("document.querySelector('[data-test=gets-panel] .cx-group')?.dataset.wire && document.querySelector('[data-test=gets-panel] .cx-group-source + .cx-group-what')?.textContent === 'plan.md lines 2–3'", "the lines wire on top");
    const { wires } = await call("GET", `/environments/${environmentId}/wires-into/${writer}`);
    assert.deepEqual(wires.map((wire: { delivers: { kind: string } }) => wire.delivers.kind), ["lines", "whole", "files"]);
    await a.waitFor("[...document.querySelectorAll('.cx-wl-what')].some((e) => e.textContent === '1 · plan.md lines 2–3')", "the canvas label to follow");
    const assembly = await call("GET", `/environments/${environmentId}/assembly/${writer}`);
    assert.deepEqual(await texts(a, "[data-test=gets-panel] .cx-piece-text"), assembly.pieces.map((piece: { text: string }) => piece.text));
  });

  const b = await browser.newPage(url);
  pages.push({ name: "B", page: b });
  await step("a second page shows the same environment and gets changes live", async () => {
    await b.waitFor(`document.querySelector('[data-module=${notes}]')`, "page B to show the modules");
    assert.equal(await b.eval("document.querySelectorAll('.cx-wire-label').length"), 3);
    // Rename on page A by double-clicking the title; page B follows without reloading.
    await b.eval("window.__notReloaded = true");
    await a.doubleClick(`[data-module=${notes}] .cx-title`);
    await a.waitFor("document.activeElement?.dataset.test === 'rename'", "the rename field");
    await a.type("Story notes");
    await a.key("Enter");
    await b.waitFor(`document.querySelector('[data-module=${notes}] .cx-title').textContent === 'Story notes'`, "page B to show the new label");
    // Moving a box on page A moves it on page B.
    const head = await a.rect(`[data-module=${writer}] .cx-kind`);
    await a.drag({ x: head.x + 60, y: head.y }, { x: head.x + 60, y: head.y + 160 });
    const { positions } = await call("GET", `/environments/${environmentId}/layout/context`);
    assert.deepEqual(positions[writer], { x: 1232, y: 224 });
    await b.waitFor(`document.querySelector('[data-module=${writer}]').style.top === '224px'`, "page B to move the box");
    assert.equal(await b.eval("window.__notReloaded"), true, "page B was not reloaded");
    await b.shot(path.join(shots, "page-b.png"));
  });

  await step("delete a wired file: the problem shows on the wire and first in What it gets", async () => {
    await a.click(`[data-module=${notes}] .cx-file[data-path="rules/basics.md"]`);
    await a.waitFor(`document.querySelector('.cx-editor[data-path="rules/basics.md"] [data-test=file-text]:not(:disabled)')`, "rules/basics.md open");
    await a.click("[data-test=delete-file]");
    assert.match(await text(a, ".cx-ed-note"), /1 wire delivers it and will show a problem: rules\/basics\.md → Writer/);
    await a.click("[data-test=confirm-delete-file]");
    await a.waitFor("document.querySelectorAll('.cx-wire-label.cx-bad').length === 1", "a wire in the error colour");
    assert.match(await text(a, ".cx-wire-label.cx-bad .cx-wl-detail"), /has no file "rules\/basics\.md" any more/);
    assert.match(await text(a, ".cx-gets-problems-list li"), /^Wire 3: "Story notes" has no file "rules\/basics\.md" any more/);
    await b.waitFor("document.querySelectorAll('.cx-wire-label.cx-bad').length === 1", "page B to show the problem");
  });

  await step("unsaved text is not lost silently", async () => {
    await a.click(`[data-module=${notes}] .cx-file[data-path="plan.md"]`);
    await a.waitFor(`document.querySelector('.cx-editor[data-path="plan.md"] [data-test=file-text]:not(:disabled)')`, "plan.md open");
    await a.click(".cx-editor [data-test=file-text]");
    await a.type("Extra line\n");
    await a.click("[data-test=close-file]");
    await a.waitFor("/has unsaved changes/.test(document.querySelector('.cx-ed-note')?.textContent ?? '')", "the question about unsaved changes");
    assert.ok(await a.eval("Boolean(document.querySelector('.cx-editor'))"), "the editor is still open");
    await a.shot(path.join(shots, "unsaved-question.png"));
    await a.click("[data-test=discard]");
    await a.waitFor("!document.querySelector('.cx-editor')", "the editor to close");
    assert.equal((await call("GET", `/modules/${notes}/file?path=plan.md`)).text, plan);
  });

  await step("delete a module: one confirmation naming its wires", async () => {
    await a.click(`[data-module=${notes}] [data-test=module-menu]`);
    await a.click(".bm-row[data-label=Delete]");
    assert.equal(await text(a, `[data-module=${notes}] .cx-confirm p`),
      "Delete “Story notes”? Its 3 wires go with it: plan.md lines 2–3 → Writer; whole module, 1 file → Writer; rules/basics.md → Writer.");
    await a.shot(path.join(shots, "confirm-delete.png"));
    await a.click(`[data-module=${notes}] .cx-confirm .ui-btn:not(.danger)`);
    const scratch = await addModule("Context", 76, 600, "Scratch");
    await a.click(`[data-module=${scratch}] [data-test=module-menu]`);
    await a.click(".bm-row[data-label=Delete]");
    assert.equal(await text(a, `[data-module=${scratch}] .cx-confirm p`), "Delete “Scratch”? It has no wires.");
    await a.click(`[data-module=${scratch}] [data-test=confirm-delete]`);
    await a.waitFor(`!document.querySelector('[data-module=${scratch}]')`, "Scratch to go");
    await b.waitFor(`!document.querySelector('[data-module=${scratch}]')`, "Scratch to go on page B");
  });

  await step("remove a wire from its exact text", async () => {
    const { wires } = await call("GET", `/environments/${environmentId}/wires-into/${writer}`);
    const broken = wires.find((wire: { delivers: { kind: string } }) => wire.delivers.kind === "files");
    await a.click(`.cx-wire-label[data-wire=${broken.id}]`);
    await a.waitFor("document.querySelector('[data-test=wire-text]')", "the wire's text");
    assert.match(await text(a, "[data-test=wire-text] .cx-wt-problems"), /has no file "rules\/basics\.md" any more/);
    await a.shot(path.join(shots, "wire-text-with-problem.png"));
    await a.click("[data-test=remove-wire]");
    await a.waitFor("document.querySelectorAll('.cx-wire-label').length === 2 && !document.querySelector('[data-test=wire-text]')", "the wire to go");
    assert.equal((await call("GET", `/environments/${environmentId}/wires-into/${writer}`)).wires.length, 2);
    await b.waitFor("document.querySelectorAll('.cx-wire-label').length === 2", "page B to drop the wire");
  });

  await step("make another environment from the bar and switch back", async () => {
    await a.click("[data-test=environment-button]");
    await a.waitFor("document.querySelector('.bm-row[data-label=\"New environment\"]')", "the environment menu");
    await a.shot(path.join(shots, "environment-menu.png"));
    await a.click('.bm-row[data-label="New environment"]');
    await a.waitFor("document.activeElement?.dataset.test === 'new-environment-name'", "the name field in the bar");
    await a.type("Research");
    await a.key("Enter");
    await a.waitFor("document.querySelector('.eb-name')?.textContent === 'Research' && !document.querySelector('.cx-hint').hidden", "the new, empty environment");
    await a.shot(path.join(shots, "new-environment.png"));
    await a.click("[data-test=environment-button]");
    await a.click(".bm-row[data-label=Writing]");
    await a.waitFor(`document.querySelector('.eb-name')?.textContent === 'Writing' && document.querySelector('[data-module=${writer}]')`, "Writing again");
  });

  await step("after the connection comes back, the page reads everything again", async () => {
    await stopServer();
    await a.waitFor("document.querySelector('.live-sign')?.dataset.state === 'lost'", "the page to see the connection drop");
    // A change made while the page was not connected (by hand, in the files).
    const environmentsFolder = path.join(dataDir, "environments");
    for (const environment of fs.readdirSync(environmentsFolder)) {
      const modulesFolder = path.join(environmentsFolder, environment, "modules");
      if (!fs.existsSync(modulesFolder)) continue;
      for (const name of fs.readdirSync(modulesFolder)) {
        const file = path.join(modulesFolder, name, "module.json");
        const record = JSON.parse(fs.readFileSync(file, "utf8"));
        if (record.id === writer) fs.writeFileSync(file, JSON.stringify({ ...record, label: "Writer two" }, null, 2) + "\n");
      }
    }
    await startServer(port);
    await a.waitFor(`document.querySelector('[data-module=${writer}] .cx-title').textContent === 'Writer two'`, "page A to read again", 15_000);
    await b.waitFor(`document.querySelector('[data-module=${writer}] .cx-title').textContent === 'Writer two'`, "page B to read again", 15_000);
  }, /ERR_CONNECTION_REFUSED|Failed to load resource|EventSource|net::/);

  console.log("\nAll steps passed.");
} catch (error) {
  console.log("FAILED");
  for (const { name, page } of pages) {
    const file = path.join(shots, `failed-${name}.png`);
    await page.shot(file).catch((shotError: unknown) => console.error(`no screenshot of page ${name}: ${shotError}`));
    console.error(`page ${name} problems: ${JSON.stringify(page.takeProblems())}`);
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  if (keep && process.exitCode !== 1) {
    const child = running();
    console.log(`Kept running: ${url} (data ${dataDir}, pid ${child?.pid}). Stop with: kill ${child?.pid}; rm -rf ${folder}`);
    child?.unref();
  } else {
    await stopServer();
    if (process.exitCode === 1) console.log(`Kept for a look: ${folder}`);
    else {
      // The screenshots stay for a look; everything else goes.
      for (const name of fs.readdirSync(folder)) if (name !== "shots") fs.rmSync(path.join(folder, name), { recursive: true, force: true });
      console.log(`Screenshots kept in ${shots} (remove the folder ${folder} when done).`);
    }
  }
}
