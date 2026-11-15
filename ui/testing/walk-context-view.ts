// Walks the whole path of the Context logic view in a headless browser with real pointer events,
// on a test instance started with --no-resume --fake-provider (its own temp data folder under ~/.cache,
// a free port, an environment with no keys and a home folder inside the temp folder, so nothing of this
// machine is read), checking the page and the stored data at each step and the page's console for
// errors. Screenshots go to <folder>/shots/.
//
//   node ui/testing/walk-context-view.ts [--keep]     (about a minute; needs /usr/bin/chromium or google-chrome-stable)
//
// --keep leaves the test instance running at the end (to look at it on the test screen) and prints
// its address, data folder and pid; stop it with `kill <pid>` and remove the folder afterwards.
//
// What a sign-in route puts before the pieces cannot come from the fake provider (it has no route), so
// those steps stand in for the app's answer to GET /providers/claude/route-pieces inside the page.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchBrowser, sleep } from "./browser.ts";
import type { Page } from "./browser.ts";
import { createTestInstance } from "./test-instance.ts";
import { walkPins } from "./walk-context-pins.ts";

const keep = process.argv.includes("--keep");
// Test data stays out of /tmp (docs/CARRY-OVER.md X8).
const folder = fs.mkdtempSync(path.join(os.homedir(), ".cache", "modularity-tests-"));
const dataDir = path.join(folder, "data");
const home = path.join(folder, "home");
const shots = path.join(folder, "shots");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(home, { recursive: true });

const instance = createTestInstance({ dataDir, home, logFile: path.join(folder, "instance.log") });
const url = await instance.start();
const call = instance.call;
const stopServer = instance.stop;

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

  // ---- the agent's menus ----
  const q = JSON.stringify;
  const inWriter = (selector: string) => `[data-module=${writer}] ${selector}`;
  const shown = (field: string) => text(a, inWriter(`[data-field=${field}] .cx-pick-text`));
  const notesOf = (field: string) => texts(a, inWriter(`[data-notes=${field}] > *`));
  const openMenu = async (field: string, firstLabel: string) => {
    await a.click(inWriter(`[data-field=${field}]`));
    await a.waitFor(`document.querySelector(${q(`.bm-row[data-label=${q(firstLabel)}]`)})`, `the ${field} menu`);
  };
  const pick = async (field: string, label: string) => {
    await openMenu(field, label);
    await a.click(`.bm-row[data-label=${q(label)}]`);
    await a.waitFor("!document.querySelector('.boxmenu')", "the menu to close");
  };
  const menuRows = () => a.eval<string[][]>(`[...document.querySelectorAll('.bm-row')].map((row) => [row.dataset.label, row.querySelector('em')?.textContent ?? "", row.querySelector('.bm-box.on') ? "chosen" : ""])`);
  const storedSettings = async (expected: { provider: string; model: string; effort: string }, what: string) => {
    const deadline = Date.now() + 3000;
    for (;;) {
      const { module } = await call("GET", `/modules/${writer}`);
      if (JSON.stringify(module.settings) === JSON.stringify(expected)) return;
      if (Date.now() > deadline) assert.deepEqual(module.settings, expected, what);
      await sleep(80);
    }
  };

  await step("agent menus: every provider with its state, then a model and an effort", async () => {
    assert.equal(await a.eval(`document.querySelectorAll(${q(inWriter(".cx-body input"))}).length + document.querySelectorAll(${q(inWriter(".cx-body textarea"))}).length`), 0, "no text fields and no prompt field on an agent");
    assert.equal(await shown("provider"), "Choose");
    assert.equal(await shown("model"), "Choose a provider first");
    await openMenu("provider", "Claude");
    assert.deepEqual(await menuRows(), [["Claude", "off", ""], ["Gemini", "off", ""], ["Fake (test only)", "ready", ""], ["Set up providers", "", ""]]);
    await a.shot(path.join(shots, "provider-menu.png"));
    await a.click('.bm-row[data-label="Fake (test only)"]');
    await storedSettings({ provider: "fake", model: "", effort: "" }, "the provider saved at once");
    await a.waitFor(`[...document.querySelectorAll(${q(inWriter("[data-notes=model] > *"))})].some((e) => e.textContent === "no model chosen: pick one")`, "the model note");
    await openMenu("model", "Fake model");
    assert.deepEqual(await menuRows(), [["Fake model", "fake-model", ""]]);
    assert.equal(await a.eval("getComputedStyle(document.querySelector('.bm-row em')).textTransform"), "none", "the id is shown as written");
    await a.shot(path.join(shots, "model-menu.png"));
    await a.click('.bm-row[data-label="Fake model"]');
    await storedSettings({ provider: "fake", model: "fake-model", effort: "" }, "the model saved at once");
    await a.waitFor(`document.querySelector(${q(inWriter("[data-field=model] .cx-pick-text"))}).textContent === "Fake model"`, "the model's label");
    assert.deepEqual(await notesOf("model"), ["fake-model"], "the id small under the label");
    assert.deepEqual(await notesOf("effort"), ["no effort chosen: pick one"]);
    await openMenu("effort", "low");
    assert.deepEqual(await menuRows(), [["low", "", ""], ["medium", "", ""], ["high", "", ""]]);
    await a.shot(path.join(shots, "effort-menu.png"));
    await a.click('.bm-row[data-label="medium"]');
    await storedSettings({ provider: "fake", model: "fake-model", effort: "medium" }, "the effort saved at once");
    await a.waitFor(`document.querySelector(${q(inWriter("[data-notes=effort]"))}).children.length === 0`, "the effort note to go");
    assert.equal(await shown("effort"), "medium");
    await openMenu("effort", "medium");
    assert.deepEqual((await menuRows()).find((row) => row[0] === "medium"), ["medium", "", "chosen"], "the chosen effort in the accent colour");
    await a.key("Escape");
    await a.waitFor("!document.querySelector('.boxmenu')", "Esc to close the menu");
  });

  await step("a model no longer in the list stays shown; an effort the model does not offer is said, not changed", async () => {
    // Changed elsewhere (another page, or by hand): the page follows live.
    await call("PUT", `/modules/${writer}/settings`, { settings: { provider: "fake", model: "fake-model-old", effort: "max" } });
    await a.waitFor(`document.querySelector(${q(inWriter("[data-field=model] .cx-pick-text"))}).textContent === "fake-model-old"`, "the page to follow");
    assert.deepEqual(await notesOf("model"), ["not in the provider's list"]);
    assert.equal(await shown("effort"), "max");
    assert.deepEqual(await notesOf("effort"), ["efforts show for a model from the list"]);
    await a.shot(path.join(shots, "model-not-in-list.png"));
    await pick("model", "Fake model");
    await storedSettings({ provider: "fake", model: "fake-model", effort: "max" }, "the effort is not changed on its own");
    await a.waitFor(`[...document.querySelectorAll(${q(inWriter("[data-notes=effort] > *"))})].some((e) => e.textContent === "“max” is not offered by Fake model: pick one")`, "the effort note");
    await a.shot(path.join(shots, "effort-not-offered.png"));
    await pick("effort", "high");
    await storedSettings({ provider: "fake", model: "fake-model", effort: "high" }, "the new effort");
    await a.waitFor(`document.querySelector(${q(inWriter("[data-notes=effort]"))}).children.length === 0`, "the effort note to go");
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
    await a.click(`.cx-wire-label[data-wire=${wires[2].id}] [data-test=wire-open]`);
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

  // The app's deliberate answer for the models of a provider that is off (409, its words shown on the
  // page) is logged by the browser as a failed resource; that one line, and only it, is expected here.
  const offModels = /status of 409 \(Conflict\) http:\/\/127\.0\.0\.1:\d+\/providers\/(claude|gemini)\/models$/;
  await step("a provider that is off: still offered, marked off, the model kept, a link to the set-up", async () => {
    await pick("provider", "Claude");
    await storedSettings({ provider: "claude", model: "fake-model", effort: "high" }, "the provider saved, model and effort kept");
    // Said once, under the provider; the model menu only says it quietly.
    await a.waitFor(`[...document.querySelectorAll(${q(inWriter("[data-notes=model] > *"))})].some((e) => e.textContent === "models show once the provider is set up")`, "the quiet words under the model");
    assert.equal(await shown("provider"), "Claude");
    assert.deepEqual(await notesOf("provider"), ["Claude is off: choose how it signs in.", "Set up providers ›"]);
    assert.equal(await shown("model"), "fake-model", "the current model is still shown");
    assert.deepEqual(await notesOf("model"), ["models show once the provider is set up"], "said once: under the provider");
    assert.deepEqual(await notesOf("conversation-pin"), [], "not said again under the conversation pin");
    const red = "rgb(211, 95, 95)";
    assert.notEqual(await a.eval(`getComputedStyle(document.querySelector(${q(inWriter("[data-notes=model] .cx-note"))})).color`), red, "the off provider's words are quiet, not red");
    // Claude is off, so its sign-in route adds nothing: nothing extra in What it gets.
    assert.equal(await a.eval("document.querySelector('[data-test=gets-route]').hidden && document.querySelector('[data-test=gets-route-total]').hidden"), true);
    await a.shot(path.join(shots, "provider-off.png"));
    await a.click(inWriter("[data-test=set-up-providers]"));
    await a.waitFor("!document.querySelector('[data-test=providers-panel]').hidden", "the providers' set-up to open");
    await a.shot(path.join(shots, "providers-set-up-from-agent.png"));
    await a.click("[data-test=providers-close]");
    await a.waitFor("document.querySelector('[data-test=providers-panel]').hidden", "the set-up to close");
  }, offModels);

  // The page's own stand-in for the app's answer about Claude's sign-in route (the fake provider has none).
  const routeText = "x-made-up-header: route=made-up; version=0;";
  const standIn = async (status: number, body: unknown) => {
    await a.eval(`(() => {
      window.__routeAnswer = { status: ${status}, body: ${q(body)} };
      if (window.__routeStandIn) return;
      window.__routeStandIn = true;
      window.__routeAsked = [];
      const real = window.fetch;
      window.fetch = (input, init) => {
        const address = String(input);
        if (!address.startsWith("/providers/claude/route-pieces")) return real(input, init);
        window.__routeAsked.push(address);
        return Promise.resolve(new Response(JSON.stringify(window.__routeAnswer.body), { status: window.__routeAnswer.status, headers: { "content-type": "application/json" } }));
      };
    })()`);
    // Any change of the agent makes the view read again; this one changes nothing.
    await call("PUT", `/modules/${writer}/settings`, { settings: { provider: "claude", model: "fake-model", effort: "high" } });
  };

  await step("What it gets: what the sign-in route puts first, under its own header and totals line (stand-in answer)", async () => {
    await standIn(200, { signIn: "personal", pieces: [{ text: routeText, source: { id: "signin-personal", label: "Made-up login (required by this sign-in route)" } }] });
    await a.waitFor("document.querySelectorAll('[data-test=gets-route] .cx-piece').length === 1", "the route's piece");
    assert.deepEqual(await a.eval("window.__routeAsked"), ["/providers/claude/route-pieces?model=fake-model"]);
    const heads = await texts(a, "[data-test=gets-panel] .cx-piece-source");
    assert.equal(heads[0], "Added by the sign-in route · Made-up login (required by this sign-in route)");
    const textsNow = await texts(a, "[data-test=gets-panel] .cx-piece-text");
    const assembly = await call("GET", `/environments/${environmentId}/assembly/${writer}`);
    assert.deepEqual(textsNow, [routeText, ...assembly.pieces.map((piece: { text: string }) => piece.text)], "the route's piece first, then the pieces in order");
    const t = assembly.report.totals;
    const chars = routeText.length;
    const tokens = Math.ceil(chars / 4);
    assert.equal(await text(a, "[data-test=gets-route-total]"), `Sign-in route · 1 piece · ${chars} chars · ${tokens} tokens est.`);
    assert.equal(await text(a, "[data-test=gets-totals]"), `3 wires · 4 pieces · ${t.characters} chars · ${t.estimatedTokens} tokens est.`);
    assert.equal(await text(a, "[data-test=gets-all-total]"), `All together · 5 pieces · ${(t.characters + chars).toLocaleString("en-US")} chars · ${t.estimatedTokens + tokens} tokens est.`);
    assert.equal(await text(a, "[data-test=agent-route-total]"), "+ 1 piece from the sign-in route");
    await a.eval("document.querySelector('.cx-gets-scroll').scrollTop = 0");
    await a.shot(path.join(shots, "what-it-gets-route-piece.png"));
  });

  await step("the sign-in route cannot say (409): its words small; official route: nothing extra", async () => {
    await standIn(409, { error: "Claude's sign-in cannot say what it adds: No Claude API key is set" });
    await a.waitFor("!document.querySelector('[data-test=gets-route-note]').hidden", "the route's words");
    assert.equal(await text(a, "[data-test=gets-route-note]"), "What the sign-in route adds is not known: Claude's sign-in cannot say what it adds: No Claude API key is set");
    assert.equal(await a.eval("document.querySelector('[data-test=gets-route]').hidden && document.querySelector('[data-test=gets-route-total]').hidden"), true);
    assert.notEqual(await a.eval("getComputedStyle(document.querySelector('[data-test=gets-route-note]')).color"), "rgb(211, 95, 95)", "not in the error colour");
    await a.shot(path.join(shots, "what-it-gets-route-error.png"));
    await standIn(200, { signIn: "official", pieces: [] });
    await a.waitFor("document.querySelector('[data-test=gets-route-note]').hidden", "the words to go");
    assert.equal(await a.eval("document.querySelector('[data-test=gets-route]').hidden && document.querySelector('[data-test=gets-all-total]').hidden"), true);
    assert.equal(await text(a, "[data-test=agent-route-total]"), "");
  });

  await step("Gemini: its sign-in route is not asked, nothing extra; back to the fake provider", async () => {
    const asked = (await a.eval<string[]>("window.__routeAsked")).length;
    await pick("provider", "Gemini");
    await storedSettings({ provider: "gemini", model: "fake-model", effort: "high" }, "Gemini saved");
    await a.waitFor(`[...document.querySelectorAll(${q(inWriter("[data-notes=provider] > *"))})].some((e) => /Gemini is off/.test(e.textContent))`, "Gemini's words under the provider");
    await a.waitFor(`[...document.querySelectorAll(${q(inWriter("[data-notes=model] > *"))})].some((e) => e.textContent === "models show once the provider is set up")`, "the quiet words under the model");
    await sleep(300);
    assert.equal((await a.eval<string[]>("window.__routeAsked")).length, asked, "no route asked for Gemini");
    assert.equal(await a.eval("document.querySelector('[data-test=gets-route]').hidden && document.querySelector('[data-test=gets-route-total]').hidden"), true);
    await pick("provider", "Fake (test only)");
    await storedSettings({ provider: "fake", model: "fake-model", effort: "high" }, "back on the fake provider");
    await a.waitFor(`document.querySelector(${q(inWriter("[data-field=model] .cx-pick-text"))}).textContent === "Fake model"`, "the model's label again");
  }, offModels);

  await walkPins({ a, call, step, environmentId, writer, notes, plan, dataDir, shots, text, texts, inWriter, shown, notesOf, openMenu, menuRows });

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
    await a.click(`.cx-wire-label[data-wire=${broken.id}] [data-test=wire-open]`);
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
    await instance.restart();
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
    const pid = instance.keepRunning();
    console.log(`Kept running: ${url} (data ${dataDir}, pid ${pid}). Stop with: kill ${pid}; rm -rf ${folder}`);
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
