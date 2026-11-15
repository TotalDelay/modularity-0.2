// Walks the Chat view and the provider set-up in a headless browser, on a test instance started with
// --no-resume --fake-provider (its own temp data folder under ~/.cache, a free port, an environment with
// no keys and a home folder inside the temp folder, so nothing of this machine is read). Checks the page
// and the stored data at each step and the page's console for errors. Screenshots go to <folder>/shots/.
//
//   node ui/testing/walk-chat-view.ts [--keep]     (about a minute; needs /usr/bin/chromium or google-chrome-stable)
//
// --keep leaves the test instance running at the end and prints its address, data folder and pid.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchBrowser, sleep } from "./browser.ts";
import type { Page } from "./browser.ts";
import { createTestInstance } from "./test-instance.ts";
import { walkProviderSetup } from "./walk-provider-setup.ts";

const keep = process.argv.includes("--keep");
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
const startServer = instance.restart;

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

const q = JSON.stringify;
const text = (page: Page, selector: string) => page.eval<string>(`document.querySelector(${q(selector)})?.textContent ?? ""`);
const texts = (page: Page, selector: string) => page.eval<string[]>(`[...document.querySelectorAll(${q(selector)})].map((e) => e.textContent)`);
const composerValue = (page: Page) => page.eval<string>(`document.querySelector('[data-test=composer]').value`);
const idle = (page: Page, what: string, ms = 8000) => page.waitFor(`document.querySelector('[data-test=chat-state]')?.textContent === 'Idle'`, what, ms);
const working = (page: Page, what: string) => page.waitFor(`document.querySelector('[data-test=chat-state]')?.textContent === 'Working'`, what, 5000);
const bottomGap = (page: Page) => page.eval<number>("(() => { const s = document.querySelector('.ch-scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight; })()");
type SessionView = { session: { id: string; title: string; state: string; error: string | null; calls: number }; messages: { role: string; content: { type: string; text?: string; path?: string }[] }[]; draft: string };

// The pieces of context the agent gets.
const rules = "Answer briefly.\nNever invent facts.\n";
const style = "Plain English, short sentences.\n";

let sessionId = "";
let routeText = "";
let agentId = "";
try {
  // ---- set-up through the routes: an agent on "fake" with a context module wired whole into it ----
  const { environment } = await call<{ environment: { id: string } }>("POST", "/environments", { name: "Writing" });
  const { module: agent } = await call<{ module: { id: string } }>("POST", `/environments/${environment.id}/modules`,
    { kind: "agent", label: "Writer", settings: { provider: "fake", model: "fake-model", effort: "low" } });
  agentId = agent.id;
  const { module: context } = await call<{ module: { id: string } }>("POST", `/environments/${environment.id}/modules`, { kind: "context", label: "House rules" });
  await call("PUT", `/modules/${context.id}/file?path=${encodeURIComponent("rules.md")}`, { text: rules });
  await call("PUT", `/modules/${context.id}/file?path=${encodeURIComponent("style.md")}`, { text: style });
  const { wire } = await call<{ wire: { id: string } }>("POST", `/environments/${environment.id}/wires`, { from: context.id, to: agent.id, delivers: { kind: "whole" } });
  // A cache pin on the wire (on its last piece, style.md); the agent keeps the default conversation pin (5 m).
  await call("PUT", `/environments/${environment.id}/wires/${wire.id}/pin`, { pin: "5m" });

  const a = await browser.newPage(url);
  pages.push({ name: "A", page: a });

  await step("switch to the Chat view, nothing open yet", async () => {
    await a.waitFor("document.querySelector('.cx-world')", "the Context logic view first");
    assert.equal(await text(a, "[data-test=view-context].on"), "Context logic view");
    await a.click("[data-test=view-chat]");
    await a.waitFor("document.querySelector('.ch-none')", "the empty Chat view");
    assert.match(await text(a, ".ch-none"), /Start a session with Writer/);
    assert.equal(await a.eval("document.querySelector('[data-test=view-chat]').classList.contains('on')"), true);
  });

  await step("new session with the only agent; the agent line", async () => {
    await a.click("[data-test=new-session]");
    await a.waitFor("document.querySelector('[data-test=composer]')", "the chat to open");
    const { sessions } = await call<{ sessions: { id: string }[] }>("GET", `/sessions?environment=${environment.id}`);
    assert.equal(sessions.length, 1);
    sessionId = sessions[0]!.id;
    await a.waitFor("document.querySelector('[data-test=agent-facts]')?.textContent !== ''", "the agent line");
    assert.equal(await text(a, "[data-test=agent-name]"), "Writer");
    // Names as the provider lists give them (the ids show only until the lists are read, or where a list has no label).
    await a.waitFor("document.querySelector('[data-test=agent-facts]')?.textContent === 'Fake (test only) · Fake model · effort low'", "the provider's and model's labels");
    assert.equal(await a.eval("document.activeElement?.dataset.test"), "composer");
  });

  await step("send a message: working at once, live text, then the answer", async () => {
    // Every state the screen shows is recorded, so a flash of "Idle" after sending would be caught.
    await a.eval(`(() => {
      window.__states = [];
      const target = document.querySelector('[data-test=chat-state]');
      new MutationObserver(() => window.__states.push(target.textContent)).observe(target, { childList: true, characterData: true, subtree: true });
      window.__live = [];
      new MutationObserver(() => { const live = document.querySelector('[data-test=live]'); if (live) window.__live.push(live.textContent); })
        .observe(document.querySelector('[data-test=chat-doc]'), { childList: true, subtree: true, characterData: true });
    })()`);
    await a.click("[data-test=composer]");
    await a.type("Hello there, who are you?");
    await a.key("Enter");
    await idle(a, "the answer to end");
    const states = await a.eval<string[]>("window.__states");
    assert.deepEqual(states.filter((word, i) => word !== states[i - 1]), ["Working", "Idle"], `states shown: ${states.join(", ")}`);
    const live = await a.eval<string[]>("window.__live");
    assert.ok(live.some((t) => t.includes("This is the fake provider.") && !t.includes("no tokens are spent")), `live text seen: ${q(live.slice(-3))}`);
    const agentTexts = await texts(a, ".ch-blk-message .ch-prose");
    assert.equal(agentTexts.at(-1), "This is the fake provider. It answers every message with this same short text, and no tokens are spent.");
    assert.equal(await composerValue(a), "");
    assert.match(await text(a, "[data-test=session-row].on .ch-row-title"), /Hello there/);
    assert.ok(await bottomGap(a) <= 4, "the chat followed the answer to the bottom");
  });

  await step("what was sent: the exact pieces in order, messages and usage", async () => {
    await a.click("[data-test=what-was-sent][data-call='1']");
    await a.waitFor("document.querySelector('[data-test=sent-pieces]')", "the call to be read");
    const { call: record } = await call<{
      call: { pieceTexts: string[]; pieces: { source: { label: string } }[]; usage: { input: number; cacheRead: number; cacheWrite: number; output: number } };
    }>("GET", `/sessions/${sessionId}/calls/1`);
    assert.deepEqual(record.pieceTexts, [rules, style]);
    const shown = await texts(a, "[data-test=sent-panel][data-call='1'] [data-piece] .cx-piece-text");
    assert.deepEqual(shown, record.pieceTexts);
    const heads = await texts(a, "[data-test=sent-panel][data-call='1'] [data-piece] .cx-piece-source");
    assert.deepEqual(heads, ["House rules · rules.md", "House rules · style.md"]);
    assert.equal(await a.eval("document.querySelectorAll('[data-test=sent-panel] [data-route]').length"), 0);
    assert.match(await text(a, "[data-test=sent-panel][data-call='1'] [data-test=sent-messages]"), /^Message 1 of this chat, exactly as shown above\.$/);
    // The pins this call sent: the wire's after its piece, the conversation pin on the last message.
    assert.deepEqual(await a.eval(`[...document.querySelectorAll("[data-test=sent-panel][data-call='1'] [data-test=sent-pieces] > *")].map((e) => e.dataset.test === "sent-pin" ? "pin" : e.dataset.piece)`), ["0", "1", "pin"]);
    assert.equal(await text(a, "[data-test=sent-panel][data-call='1'] [data-test=sent-pieces] [data-test=sent-pin]"), "◆Cache pin 5 m sent here · caches everything above · about 17 tokens");
    assert.equal(await text(a, "[data-test=sent-panel][data-call='1'] [data-test=sent-messages] + [data-test=sent-pin]"),
      "◆Conversation pin 5 m sent on the last message (message 1) · caches everything above plus the conversation");
    const panel = await a.rect("[data-test=sent-panel][data-call='1']");
    await a.shot(path.join(shots, "what-was-sent-pins.png"), { left: panel.left - 6, top: Math.max(0, panel.top - 6), width: panel.width + 12, height: Math.min(panel.height + 12, 980) });
    // The fake provider's usage comes from its pretend cache (the agent's conversation pin writes it): shown as recorded.
    const used = record.usage;
    assert.ok(used.cacheWrite > 0, "the first call wrote the cache");
    assert.equal(await text(a, "[data-test=sent-panel][data-call='1'] [data-test=sent-usage]"),
      `Input${used.input}Cache read${used.cacheRead}Cache write${used.cacheWrite}Output${used.output}`);
  });

  await step("words typed while it works are queued; Send now", async () => {
    let done = false;
    for (let attempt = 1; attempt <= 3 && !done; attempt++) {
      await a.click("[data-test=composer]");
      await a.type(`First of two (${attempt})`);
      await a.key("Enter");
      await working(a, "the agent to work");
      // The fake answers in under a second: the second message goes in at once, through the typing box's own keys.
      await a.eval(`(() => {
        const box = document.querySelector('[data-test=composer]');
        box.focus();
        box.value = 'Second, while it works';
        box.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      })()`);
      const queued = await a.waitFor("document.querySelector('[data-test=queued]')", "the queued message", 1500).then(() => true, () => false);
      if (!queued) { await idle(a, "the answer to end"); continue; }
      assert.match(await text(a, "[data-test=queued]"), /Second, while it works/);
      await a.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}a-queued.png`));
      await a.click("[data-test=send-now]");
      await idle(a, "the answer after send now");
      done = true;
    }
    assert.ok(done, "the second message was never queued (the fake answered too fast three times)");
    const view = await call<SessionView>("GET", `/sessions/${sessionId}`);
    const lastUser = view.messages.filter((message) => message.role === "user").at(-1)!;
    assert.deepEqual(lastUser.content.map((part) => part.text).slice(-1), ["Second, while it works"]);
    assert.ok((await texts(a, ".ch-blk-call .ch-faint")).some((t) => t.includes("cut by Send now")), "the cut call shows");
    assert.equal(await a.eval("document.querySelector('[data-test=queued]')"), null);
  });

  await step("Stop while it answers", async () => {
    await a.click("[data-test=composer]");
    await a.type("This one gets stopped");
    await a.key("Enter");
    await working(a, "the agent to work");
    await a.click("[data-test=stop]");
    await idle(a, "the stop");
    const view = await call<SessionView>("GET", `/sessions/${sessionId}`);
    assert.equal(view.session.state, "idle");
    const facts = await texts(a, ".ch-call-facts");
    const rows = await texts(a, ".ch-blk-call .ch-faint");
    assert.ok(facts.at(-1)!.includes("stopped") || rows.some((t) => t.includes("stopped")), `the stopped call shows: ${q(facts.slice(-2))} ${q(rows)}`);
  });

  await step("typing box: Shift+Enter, its own undo, growing, unknown command", async () => {
    await a.click("[data-test=composer]");
    await a.type("line one");
    await a.key("Enter", 8);
    await a.type("line two");
    assert.equal(await composerValue(a), "line one\nline two");
    const before = (await a.rect("[data-test=composer]")).height;
    await a.ctrl("z");
    assert.equal(await composerValue(a), "line one\n");
    await a.ctrl("y");
    assert.equal(await composerValue(a), "line one\nline two");
    for (let i = 3; i <= 40; i++) { await a.key("Enter", 8); await a.type(`line ${i}`); }
    const grown = (await a.rect("[data-test=composer]")).height;
    const chat = (await a.rect(".ch-chat")).height;
    assert.ok(grown > before, `it grows (${before} → ${grown})`);
    assert.ok(grown <= chat / 2 + 1, `at most half the chat (${grown} of ${chat})`);
    await a.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}a-tall-typing-box.png`));
    await a.eval(`(() => { const box = document.querySelector('[data-test=composer]'); box.select(); })()`);
    await a.type("/nothing");
    await a.key("Enter");
    assert.match(await text(a, "[data-test=composer-error]"), /There is no command \/nothing here; nothing was sent/);
    await a.eval(`(() => { const box = document.querySelector('[data-test=composer]'); box.select(); })()`);
    await a.key("Backspace");
    assert.equal(await composerValue(a), "");
  });

  await step("paste a picture and send it", async () => {
    await a.click("[data-test=composer]");
    await a.eval(`(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 48; canvas.height = 32;
      const g = canvas.getContext('2d'); g.fillStyle = '#e68e0d'; g.fillRect(0, 0, 48, 32); g.fillStyle = '#090909'; g.fillRect(12, 8, 24, 16);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const data = new DataTransfer();
      data.items.add(new File([blob], 'square.png', { type: 'image/png' }));
      document.querySelector('[data-test=composer]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    })()`);
    await a.waitFor("document.querySelector('[data-test=attached]')", "the picture beside the typing box");
    assert.equal(await composerValue(a), "[image #1] ");
    await a.type("What is in this picture?");
    await a.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}a-picture-attached.png`));
    await a.key("Enter");
    await idle(a, "the answer about the picture");
    await a.waitFor("[...document.querySelectorAll('.ch-pic')].some((img) => img.complete && img.naturalWidth === 48)", "the sent picture to show");
    const view = await call<SessionView>("GET", `/sessions/${sessionId}`);
    const sent = view.messages.filter((message) => message.role === "user").at(-1)!;
    assert.deepEqual(sent.content.map((part) => part.type).sort(), ["image", "text"]);
    assert.equal(sent.content.find((part) => part.type === "text")!.text, "[image #1] What is in this picture?");
    assert.equal(await a.eval("document.querySelector('[data-test=attached]')"), null);
  });

  await step("drop a picture, then remove it again", async () => {
    await a.eval(`(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 20; canvas.height = 20;
      canvas.getContext('2d').fillRect(0, 0, 20, 20);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const data = new DataTransfer();
      data.items.add(new File([blob], 'one.png', { type: 'image/png' }));
      data.items.add(new File([blob], 'two.png', { type: 'image/png' }));
      document.querySelector('[data-test=composer-box]').dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    })()`);
    await a.waitFor("document.querySelectorAll('[data-test=attached]').length === 2", "two dropped pictures");
    assert.equal(await composerValue(a), "[image #1] [image #2] ");
    await a.click("[data-test=attached]:first-child .ch-attach-x");
    assert.equal(await composerValue(a), "[image #1] ");
    await a.click("[data-test=attached] .ch-attach-x");
    assert.equal(await composerValue(a), "");
    assert.equal(await a.eval("document.querySelectorAll('[data-test=attached]').length"), 0);
  });

  await step("rename the session in place", async () => {
    await a.doubleClick("[data-test=chat-title]");
    await a.waitFor("document.activeElement?.dataset.test === 'chat-title-input'", "the title field");
    await a.type("Talking to the fake");
    await a.key("Enter");
    await a.waitFor("document.querySelector('[data-test=chat-title]').textContent === 'Talking to the fake'", "the new title");
    assert.equal((await call<SessionView>("GET", `/sessions/${sessionId}`)).session.title, "Talking to the fake");
    assert.equal(await text(a, "[data-test=session-row].on .ch-row-title"), "Talking to the fake");
  });

  const b = await browser.newPage(url);
  pages.push({ name: "B", page: b });

  await step("a second page shows the same chat and sees a message arrive live", async () => {
    await b.waitFor("document.querySelector('[data-test=chat-title]')?.textContent === 'Talking to the fake'", "page B to open the same chat");
    await b.eval(`(() => {
      window.__live = [];
      new MutationObserver(() => { const live = document.querySelector('[data-test=live]'); if (live) window.__live.push(live.textContent); })
        .observe(document.querySelector('[data-test=chat-doc]'), { childList: true, subtree: true, characterData: true });
    })()`);
    await a.click("[data-test=composer]");
    await a.type("Sent from page A");
    await a.key("Enter");
    await b.waitFor("[...document.querySelectorAll('.ch-user-text')].some((e) => e.textContent === 'Sent from page A')", "page B to show the message");
    await idle(b, "page B to see the answer end");
    const live = await b.eval<string[]>("window.__live");
    assert.ok(live.some((t) => t.includes("fake provider")), "page B saw the live text");
    await sleep(200);
    assert.ok(await bottomGap(a) <= 4 && await bottomGap(b) <= 4, "both pages followed to the bottom");
    await b.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}a-page-b.png`));
  });

  await step("the draft is saved, kept over a reload and shown in the other page", async () => {
    await a.click("[data-test=composer]");
    await a.type("A draft I keep");
    await sleep(600);
    assert.equal((await call<{ text: string }>("GET", `/sessions/${sessionId}/draft`)).text, "A draft I keep");
    await b.waitFor("document.querySelector('[data-test=composer]').value === 'A draft I keep'", "page B to show the draft");
    await a.goto(url);
    await a.waitFor("document.querySelector('[data-test=composer]')?.value === 'A draft I keep'", "the draft after a reload");
    assert.ok(await a.eval("document.querySelector('[data-test=view-chat]').classList.contains('on')"), "the Chat view is remembered");
    await a.eval(`(() => { const box = document.querySelector('[data-test=composer]'); box.focus(); box.select(); })()`);
    await a.key("Backspace");
    await sleep(600);
    assert.equal((await call<{ text: string }>("GET", `/sessions/${sessionId}/draft`)).text, "");
  });

  await step("an error is shown in the chat in the app's own words", async () => {
    await call("PUT", `/modules/${agentId}/settings`, { settings: { provider: "nowhere", model: "fake-model", effort: "low" } });
    await a.waitFor("!document.querySelector('[data-test=agent-problem]').closest('[hidden]')", "the agent line to show the provider problem");
    assert.match(await text(a, "[data-test=agent-problem]"), /nowhere/);
    await a.click("[data-test=composer]");
    await a.type("This will fail");
    await a.key("Enter");
    await a.waitFor("document.querySelector('[data-test=chat-error]')", "the error in the chat");
    const view = await call<SessionView>("GET", `/sessions/${sessionId}`);
    assert.equal(view.session.state, "error");
    assert.equal(await text(a, "[data-test=chat-error]"), view.session.error);
    assert.equal(await text(a, "[data-test=chat-state]"), "Error");
    await a.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}a-error.png`));
    await call("PUT", `/modules/${agentId}/settings`, { settings: { provider: "fake", model: "fake-model", effort: "low" } });
    await a.waitFor("document.querySelector('[data-test=agent-problem]').closest('[hidden]')", "the provider problem to go");
    await a.click("[data-test=composer]");
    await a.type("Try again");
    await a.key("Enter");
    await idle(a, "the answer after the error");
    assert.equal(await a.eval("document.querySelector('[data-test=chat-error]')"), null);
  }, /404/);

  await step("scrolled up: new messages do not move the view; Back to bottom", async () => {
    // One mouse wheel notch moves 8 % of the box (never under two rows), not the browser's big step (U8).
    const scrollTop = () => a.eval<number>("document.querySelector('.ch-scroll').scrollTop");
    const box = await a.rect(".ch-scroll");
    const start = await scrollTop();
    await a.wheel({ x: box.x, y: box.y }, -186);
    const moved = start - await scrollTop();
    assert.ok(Math.abs(moved - Math.max(box.height * 0.08, 2 * 24)) < 3, `one notch moved ${moved} px (box ${box.height} px)`);
    for (let notch = 0; notch < 5; notch++) await a.wheel({ x: box.x, y: box.y }, -186);
    const keptTop = await scrollTop();
    const firstKey = await a.eval<string>("(() => { const s = document.querySelector('.ch-scroll').getBoundingClientRect().top; return [...document.querySelectorAll('.ch-doc > .ch-blk')].find((b) => b.getBoundingClientRect().bottom > s + 1).dataset.key; })()");
    const firstTop = await a.eval<number>(`document.querySelector('.ch-doc > [data-key=${firstKey}]').getBoundingClientRect().top`);
    for (const words of ["One from the side", "Two from the side"]) {
      await call("POST", `/sessions/${sessionId}/messages`, { text: words });
      await a.waitFor(`[...document.querySelectorAll('.ch-user-text')].some((e) => e.textContent === ${q(words)})`, "the message from the side");
      await idle(a, "its answer");
    }
    assert.equal(await scrollTop(), keptTop);
    assert.equal(await a.eval<number>(`document.querySelector('.ch-doc > [data-key=${firstKey}]').getBoundingClientRect().top`), firstTop);
    await a.waitFor("!document.querySelector('[data-test=back-to-bottom]').hidden", "Back to bottom");
    await a.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}a-scrolled-up.png`));
    await a.click("[data-test=back-to-bottom]");
    await a.waitFor("(() => { const s = document.querySelector('.ch-scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight <= 4; })()", "the bottom");
    assert.equal(await a.eval("document.querySelector('[data-test=back-to-bottom]').hidden"), true);
  });

  await step("the connection drops and comes back: both pages read again", async () => {
    await stopServer();
    await a.waitFor("document.querySelector('.live-sign').dataset.state === 'lost'", "page A to see the drop", 10_000);
    // While the app is away the title changes on disk; after the reconnection both pages must show it.
    const file = path.join(dataDir, "sessions", sessionId, "session.json");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    record.title = "Changed while away";
    // And it now waits for a usage limit to reset (made up here: the fake provider has no limit).
    record.state = "waiting_reset";
    record.limit = { reason: "Usage limit reached (made up by the walk)", until: Date.now() + 2 * 3600_000, untilFrom: "provider", carryOnAt: null };
    fs.writeFileSync(file, JSON.stringify(record, null, 2));
    // And call 1 now says its sign-in route put a piece before the module pieces (made up: the fake has no route).
    const callFile = path.join(dataDir, "sessions", sessionId, "calls", "0001.json");
    const callRecord = JSON.parse(fs.readFileSync(callFile, "utf8"));
    routeText = "A line the sign-in route puts first (made up by the walk).";
    callRecord.routePieces = [{ source: { id: "signin-test", label: "Test route (required by this sign-in route)" }, text: routeText, size: routeText.length }];
    fs.writeFileSync(callFile, JSON.stringify(callRecord, null, 2));
    await a.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}a-connection-lost.png`));
    await startServer();
    for (const page of [a, b]) {
      await page.waitFor("document.querySelector('[data-test=chat-title]').textContent === 'Changed while away'", "the page to read again", 15_000);
      await page.waitFor("document.querySelector('.live-sign').dataset.state === 'live'", "live again", 10_000);
    }
    // "What was sent" of call 1, read again, shows the route's piece first, labelled as added by the sign-in.
    await a.click("[data-test=what-was-sent][data-call='1']");
    await a.click("[data-test=what-was-sent][data-call='1']");
    await a.waitFor("document.querySelector('[data-test=sent-panel][data-call=\\'1\\'] [data-route]')", "the route piece");
    assert.deepEqual(await texts(a, "[data-test=sent-panel][data-call='1'] .cx-piece-source"),
      ["Added by the sign-in route · Test route (required by this sign-in route)", "House rules · rules.md", "House rules · style.md"]);
    assert.deepEqual(await texts(a, "[data-test=sent-panel][data-call='1'] .cx-piece-text"), [routeText, rules, style]);
    await a.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}b-route-piece.png`));
    await a.click("[data-test=what-was-sent][data-call='1']");
    // The usage-limit wait: when it resets, the switch to carry on by itself, carrying on now.
    await a.waitFor("document.querySelector('[data-test=limit]')", "the usage-limit notice");
    // Late in the evening the reset falls on the next day, and the date is said too.
    assert.match(await text(a, "[data-test=limit]"), /The usage limit is reached\. It resets in 2 h, at (\d\d? [A-Z][a-z]{2} )?\d\d:\d\d\./);
    assert.match(await text(a, "[data-test=limit]"), /Usage limit reached \(made up by the walk\)/);
    assert.equal(await text(a, "[data-test=chat-state]"), "Usage limit");
    assert.equal(await text(a, "[data-test=session-row].on .ch-row-state"), "Usage limit");
    await a.click("[data-test=carry-on-at-reset]");
    await a.waitFor("document.querySelector('[data-test=carry-on-at-reset]')?.classList.contains('on')", "carry on by itself: On");
    assert.match(await text(a, "[data-test=limit]"), /It carries on at (\d\d? [A-Z][a-z]{2} )?\d\d:\d\d\./);
    await a.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}a-usage-limit.png`));
    await a.click("[data-test=carry-on]");
    await idle(a, "the wait to end");
    assert.equal(await a.eval("document.querySelector('[data-test=limit]')"), null);
    await a.click("[data-test=composer]");
    await a.type("After the reconnection");
    await a.key("Enter");
    await b.waitFor("[...document.querySelectorAll('.ch-user-text')].some((e) => e.textContent === 'After the reconnection')", "page B to follow live again");
    await idle(a, "the answer");
  }, /ERR_CONNECTION_REFUSED|Failed to load resource|EventSource|net::/);

  await walkProviderSetup({ step, page: a, call, home, shots, nextShot: () => shotNumber + 1 });

  await step("the agent link switches to the Context logic view and points the agent out", async () => {
    await a.click("[data-test=change-agent]");
    await a.waitFor(`document.querySelector('.cx-box[data-module=${agentId}].cx-pointed')`, "the agent pointed out");
    assert.ok(await a.eval("document.querySelector('[data-test=view-context]').classList.contains('on')"));
    await a.shot(path.join(shots, `${String(shotNumber + 1).padStart(2, "0")}a-agent-pointed-out.png`));
    await a.goto(url);
    await a.waitFor("document.querySelector('.cx-world')", "the Context logic view kept over a reload");
    await a.click("[data-test=view-chat]");
    await a.waitFor("document.querySelector('[data-test=chat-title]')?.textContent === 'Changed while away'", "back in the same chat");
  });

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
      for (const name of fs.readdirSync(folder)) if (name !== "shots") fs.rmSync(path.join(folder, name), { recursive: true, force: true });
      console.log(`Screenshots kept in ${shots} (remove the folder ${folder} when done).`);
    }
  }
}
