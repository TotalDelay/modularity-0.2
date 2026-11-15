// The cache pin steps of walk-context-view.ts (kept apart so neither file grows too long): pins placed by the user
// from a wire's label and the agent's menu, shown where they sit, warmth live after calls sent through the routes
// (written, read, the time running out on the page's own clock, the text changed), the refusals in red, and the
// greyed "not sent" marks of a provider that takes no pins. Run through walk-context-view.ts, never on its own.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "./browser.ts";
import type { Page } from "./browser.ts";

export type PinWalk = {
  a: Page;
  call: <T = Record<string, any>>(method: string, address: string, body?: unknown) => Promise<T>;
  step: (name: string, work: () => Promise<void>, allowProblems?: RegExp) => Promise<void>;
  environmentId: string;
  writer: string;
  notes: string;
  /** plan.md's text as the walk wrote it (put back at the end). */
  plan: string;
  dataDir: string;
  shots: string;
  text: (page: Page, selector: string) => Promise<string>;
  texts: (page: Page, selector: string) => Promise<string[]>;
  inWriter: (selector: string) => string;
  shown: (field: string) => Promise<string>;
  notesOf: (field: string) => Promise<string[]>;
  openMenu: (field: string, firstLabel: string) => Promise<void>;
  menuRows: () => Promise<string[][]>;
};

/** Leaves the agent on the fake provider with the default conversation pin, its three wires without pins, plan.md as it was. */
export async function walkPins(w: PinWalk): Promise<void> {
  const { a, call, step, environmentId, writer, notes, plan, dataDir, shots, text, texts, inWriter, shown, notesOf, openMenu, menuRows } = w;
  const q = JSON.stringify;
  const wiresNow = async () => (await call<{ wires: { id: string; delivers: { kind: string }; pin?: string }[] }>("GET", `/environments/${environmentId}/wires-into/${writer}`)).wires;
  const wireOf = async (kind: string) => (await wiresNow()).find((wire) => wire.delivers.kind === kind)!;
  const onLabel = (wireId: string, selector: string) => `.cx-wire-label[data-wire=${wireId}] ${selector}`;
  const inGets = (selector: string) => `[data-module=${writer}] [data-test=gets-panel] ${selector}`;
  const closeUp = async (name: string, selector: string, pad = 14) => {
    await a.eval(`document.querySelector(${q(selector)}).scrollIntoView({ block: "center", inline: "center" })`);
    await sleep(150);
    const r = await a.rect(selector);
    await a.shot(path.join(shots, `${name}.png`), { left: r.left - pad, top: r.top - pad, width: r.width + 2 * pad, height: r.height + 2 * pad });
  };
  const setWirePin = async (wireId: string, label: string) => {
    await a.click(onLabel(wireId, "[data-test=wire-pin]"));
    await a.waitFor(`document.querySelector(${q(`.bm-row[data-label=${q(label)}]`)})`, "the pin menu");
    await a.click(`.bm-row[data-label=${q(label)}]`);
    await a.waitFor("!document.querySelector('.boxmenu')", "the pin menu to close");
  };
  const storedPin = async (wireId: string, expected: string | undefined) => {
    const deadline = Date.now() + 3000;
    for (;;) {
      const wire = (await wiresNow()).find((item) => item.id === wireId);
      if (wire?.pin === expected) return;
      if (Date.now() > deadline) assert.equal(wire?.pin, expected, "the stored pin");
      await sleep(80);
    }
  };
  const markLines = (selector: string) => texts(a, `${selector} .pm-line`);
  let session = "";
  const sendAndWait = async (words: string) => {
    if (!session) session = (await call("POST", "/sessions", { environmentId, agentModuleId: writer })).session.id;
    await call("POST", `/sessions/${session}/messages`, { text: words });
    const deadline = Date.now() + 15_000;
    for (;;) {
      const { session: now } = await call("GET", `/sessions/${session}`);
      if (now.state !== "running") return now;
      if (Date.now() > deadline) throw new Error("the answer did not come");
      await sleep(100);
    }
  };
  let whole = "";
  let files = "";
  let lines = "";

  await step("pins: set a wire's pin from its label; the mark shows on the label and in What it gets", async () => {
    whole = (await wireOf("whole")).id;
    files = (await wireOf("files")).id;
    lines = (await wireOf("lines")).id;
    assert.equal(await text(a, onLabel(whole, "[data-test=wire-pin]")), "pin▾", "no pin yet: only the faint way to set one");
    await a.click(onLabel(whole, "[data-test=wire-pin]"));
    await a.waitFor("document.querySelector('.bm-row')", "the pin menu");
    assert.deepEqual(await menuRows(), [["No pin", "nothing cached here", "chosen"], ["◆ 5 m", "keeps it 5 minutes", ""], ["◆ 1 h", "keeps it an hour", ""]]);
    await closeUp("pin-menu", ".bm-col", 6);
    await a.click('.bm-row[data-label="◆ 5 m"]');
    await storedPin(whole, "5m");
    await a.waitFor(`document.querySelector(${q(onLabel(whole, ".cx-wl-pin-mark"))}).textContent === "◆ 5 m" && document.querySelector(${q(onLabel(whole, "[data-test=wire-warmth]"))}).textContent === "cold"`, "the pin on the label");
    assert.equal(await a.eval(`document.querySelector(${q(onLabel(whole, "[data-test=wire-warmth]"))}).title`), "not cached yet: no call has sent it");
    // In What it gets: right after the last piece the wire delivers (rules/basics.md, piece 3 of 4).
    await a.waitFor(`document.querySelector(${q(inGets(`.cx-group[data-wire=${whole}] [data-test=pin-mark]`))})`, "the pin mark in What it gets");
    assert.equal(await a.eval(`document.querySelector(${q(inGets(`.cx-group[data-wire=${whole}] [data-test=pin-mark]`))}).previousElementSibling.dataset.index`), "2");
    const assembly = await call("GET", `/environments/${environmentId}/assembly/${writer}`);
    const covers = assembly.report.pins.list[0].coversTokens;
    assert.equal(await text(a, inGets(`.cx-group[data-wire=${whole}] .pm-words`)), `Cache pin 5 m · caches everything above · about ${covers} tokens`);
    assert.deepEqual(await markLines(inGets(`.cx-group[data-wire=${whole}]`)), ["not cached yet: no call has sent it"]);
    await closeUp("wire-label-with-pin", `.cx-wire-label[data-wire=${whole}]`, 30);
  });

  await step("pins: the agent's conversation pin, from the default to its own", async () => {
    assert.equal(await shown("conversation-pin"), "5 m (default)");
    assert.equal(await text(a, inGets("[data-test=gets-conversation] .pm-words")), "Conversation pin 5 m · on the last message · caches everything above plus the conversation");
    await openMenu("conversation-pin", "Off");
    assert.deepEqual(await menuRows(), [["Off", "", ""], ["5 m", "the default", "chosen"], ["1 h", "", ""]]);
    await closeUp("conversation-pin-menu", ".bm-col", 6);
    await a.click('.bm-row[data-label="5 m"]');
    await a.waitFor("!document.querySelector('.boxmenu')", "the menu to close");
    const deadline = Date.now() + 3000;
    while ((await call("GET", `/modules/${writer}`)).module.settings.conversationPin !== "5m") {
      if (Date.now() > deadline) throw new Error("the conversation pin was not stored");
      await sleep(80);
    }
    await a.waitFor(`document.querySelector(${q(inWriter("[data-field=conversation-pin] .cx-pick-text"))}).textContent === "5 m"`, "the agent's own 5 m");
    await closeUp("agent-with-conversation-pin", inWriter(".cx-in-area"), 10);
  });

  await step("pins: one message sent: warm (written) with a countdown, live, without reloading", async () => {
    await a.eval("window.__notReloaded = true");
    await sendAndWait("Hello");
    await a.waitFor(`/^warm \\dm$/.test(document.querySelector(${q(onLabel(whole, "[data-test=wire-warmth]"))}).textContent)`, "warm on the label");
    const first = await markLines(inGets(`.cx-group[data-wire=${whole}]`));
    assert.equal(first.length, 1);
    assert.match(first[0]!, /^Fake model · warm \(written, not read yet\) · 4 m \d+ s left$/);
    assert.match((await markLines(inGets("[data-test=gets-conversation]")))[0]!, /^Fake model · warm \(written, not read yet\) · 4 m \d+ s left$/);
    // The countdown ticks on the page by itself.
    await sleep(2200);
    const later = (await markLines(inGets(`.cx-group[data-wire=${whole}]`)))[0]!;
    assert.notEqual(later, first[0], "the countdown moved");
    assert.equal(await a.eval("window.__notReloaded"), true, "not reloaded");
    await closeUp("wire-label-warm", `.cx-wire-label[data-wire=${whole}]`, 30);
    await a.eval(`document.querySelector(${q(inGets(`.cx-group[data-wire=${whole}]`))}).scrollIntoView({ block: "start" })`);
    await closeUp("what-it-gets-warm-written", inGets(".cx-gets-scroll"), 4);
  });

  await step("pins: sent again: warm (the provider read it); when the time runs out it turns cold by itself", async () => {
    await sendAndWait("Again");
    await a.waitFor(`/warm \\(the provider read it\\)/.test(document.querySelector(${q(inGets(`.cx-group[data-wire=${whole}] .pm-line`))})?.textContent ?? "")`, "read on the second call");
    assert.match(await text(a, inGets("[data-test=gets-conversation] .pm-line")), /^Fake model · warm \(the provider read it\) · 4 m \d+ s left$/);
    await closeUp("what-it-gets-warm-read", inGets(".cx-gets-scroll"), 4);
    // Six minutes later on the page's clock only: no reading from the app, the page says it itself.
    await a.eval("(() => { const real = Date.now; window.__realNow = real; Date.now = () => real() + 6 * 60_000; })()");
    await a.waitFor(`document.querySelector(${q(inGets(`.cx-group[data-wire=${whole}] .pm-line`))}).textContent === "Fake model · cold: the time ran out"`, "cold by itself");
    assert.equal(await text(a, onLabel(whole, "[data-test=wire-warmth]")), "cold");
    assert.match(await a.eval<string>(`document.querySelector(${q(onLabel(whole, "[data-test=wire-warmth]"))}).title`), /^Fake model · cold: the time ran out$/);
    await a.eval("Date.now = window.__realNow");
    await a.waitFor(`/^warm \\dm$/.test(document.querySelector(${q(onLabel(whole, "[data-test=wire-warmth]"))}).textContent)`, "warm again on the real clock");
  });

  await step("pins: the text before a pin changed: cold, said why", async () => {
    await call("PUT", `/modules/${notes}/file?path=plan.md`, { text: `${plan}Step five: rest\n` });
    await a.waitFor(`document.querySelector(${q(inGets(`.cx-group[data-wire=${whole}] .pm-line`))})?.textContent === "Fake model · cold: the text changed"`, "cold: the text changed");
    assert.equal(await text(a, onLabel(whole, "[data-test=wire-warmth]")), "cold");
    assert.equal(await a.eval(`document.querySelector(${q(onLabel(whole, "[data-test=wire-warmth]"))}).title`), "Fake model · cold: the text changed");
    await a.click(onLabel(whole, "[data-test=wire-pin]"));
    await a.waitFor("document.querySelector('.bm-row')", "the pin menu");
    assert.deepEqual((await menuRows())[1], ["◆ 5 m", "cold: the text changed", "chosen"], "the reason in the menu too");
    await a.key("Escape");
    await call("PUT", `/modules/${notes}/file?path=plan.md`, { text: plan });
  });

  await step("pins: a 1 h pin after a 5 m pin is refused, in red on its label and in What it gets", async () => {
    await setWirePin(files, "◆ 1 h");
    await storedPin(files, "1h");
    await a.waitFor(`document.querySelector(${q(`.cx-wire-label[data-wire=${files}]`)}).classList.contains("cx-bad")`, "the wire in red");
    const words = await text(a, onLabel(files, ".pm-problem.pm-blocking"));
    assert.match(words, /^The 1 h pin after "rules\/basics\.md" of "Notes" comes after the 5 m pin after "rules\/basics\.md" of "Notes"; Fake \(test only\) takes longer pins first .* so calls are refused until it is moved up or made 5 m\.$/);
    const red = "rgb(211, 95, 95)";
    assert.equal(await a.eval(`getComputedStyle(document.querySelector(${q(onLabel(files, ".pm-problem"))})).color`), red);
    assert.ok((await texts(a, inGets("[data-test=gets-problem]"))).includes(`Wire 3: ${words}`), "at the top of What it gets too");
    assert.equal(await text(a, inGets(`.cx-group[data-wire=${files}] .pm-problem.pm-blocking`)), words, "under its mark");
    assert.match(await text(a, inWriter(".cx-gets-problems")), /calls refused: a pin problem/);
    await closeUp("wire-label-refused", `.cx-wire-label[data-wire=${files}]`, 30);
  });

  let fifth = "";
  await step("pins: five pins: the agent's calls are refused, in red at the top, and a call is not sent", async () => {
    await setWirePin(files, "◆ 5 m");
    await setWirePin(lines, "◆ 5 m");
    await storedPin(lines, "5m");
    // 9 tokens before it: under the 10 the fake provider caches from: said quietly, not in red.
    await a.waitFor(`document.querySelector(${q(onLabel(lines, ".pm-problem"))})`, "the short pin's words");
    assert.match(await text(a, onLabel(lines, ".pm-problem")), /covers about 9 tokens; Fake \(test only\) caches only from 10 tokens on/);
    assert.equal(await a.eval(`document.querySelector(${q(onLabel(lines, ".pm-problem"))}).classList.contains("pm-blocking") || document.querySelector(${q(`.cx-wire-label[data-wire=${lines}]`)}).classList.contains("cx-bad")`), false, "quiet");
    fifth = (await call("POST", `/environments/${environmentId}/wires`, { from: notes, to: writer, delivers: { kind: "lines", file: "plan.md", from: 1, to: 1 } })).wire.id;
    await call("PUT", `/environments/${environmentId}/wires/${fifth}/pin`, { pin: "5m" });
    await a.waitFor(`[...document.querySelectorAll(${q(inGets("[data-test=gets-problem]"))})].some((e) => /takes at most 4 cache pins/.test(e.textContent))`, "the refusal at the top");
    const top = (await texts(a, inGets("[data-test=gets-problem]"))).find((words) => /takes at most 4/.test(words))!;
    assert.match(top, /^Fake \(test only\) takes at most 4 cache pins in one request; this agent has 5 \(4 on wires and the conversation pin\)\. Calls are refused until 1 is removed;/);
    assert.equal(await a.eval(`getComputedStyle([...document.querySelectorAll(${q(inGets("[data-test=gets-problem]"))})].find((e) => /takes at most 4/.test(e.textContent))).color`), "rgb(211, 95, 95)");
    const refused = await sendAndWait("Refused?");
    assert.equal(refused.state, "error");
    assert.equal(refused.error, top, "the call is refused with exactly those words");
    await a.eval(`document.querySelector(${q(inGets(".cx-gets-scroll"))}).scrollTop = 0`);
    await closeUp("what-it-gets-refused", inGets(".cx-gets-scroll"), 4);
  });

  await step("pins: a provider that takes none: marks greyed, not sent; the default conversation pin is no problem", async () => {
    await call("DELETE", `/environments/${environmentId}/wires/${fifth}`);
    for (const id of [whole, files, lines]) await call("PUT", `/environments/${environmentId}/wires/${id}/pin`, { pin: null });
    await call("PUT", `/environments/${environmentId}/wires/${whole}/pin`, { pin: "1h" });
    // Gemini on its official sign-in without a key: there, and taking no pins. The agent's conversation pin back to the default.
    await call("PUT", "/settings", { providers: { gemini: { signIn: "official" } } });
    await call("PUT", `/modules/${writer}/settings`, { settings: { provider: "gemini", model: "gemini-made-up", effort: "low" } });
    const removePin = async () => {
      // There is no "back to the default" in the menu; the test sets it so in the file.
      const environmentsFolder = path.join(dataDir, "environments");
      for (const environment of fs.readdirSync(environmentsFolder)) {
        const modulesFolder = path.join(environmentsFolder, environment, "modules");
        if (!fs.existsSync(modulesFolder)) continue;
        for (const name of fs.readdirSync(modulesFolder)) {
          const file = path.join(modulesFolder, name, "module.json");
          const record = JSON.parse(fs.readFileSync(file, "utf8"));
          if (record.id !== writer) continue;
          delete record.settings.conversationPin;
          fs.writeFileSync(file, JSON.stringify({ ...record, format: 1 }, null, 2) + "\n");
        }
      }
      await call("POST", "/reindex");
    };
    await removePin();
    await a.waitFor(`document.querySelector(${q(inGets(`.cx-group[data-wire=${whole}] [data-test=pin-mark]`))})?.classList.contains("pm-unsent")`, "the mark greyed");
    assert.deepEqual(await markLines(inGets(`.cx-group[data-wire=${whole}]`)), ["not sent: Gemini takes no cache pins"]);
    assert.equal(await text(a, onLabel(whole, "[data-test=wire-warmth]")), "not sent");
    assert.equal(await a.eval(`document.querySelector(${q(inGets("[data-test=gets-conversation] [data-test=pin-mark]"))}).classList.contains("pm-unsent")`), true);
    // The wire pin the user placed is said to be ignored, quietly.
    assert.deepEqual(await texts(a, inGets("[data-test=gets-problem]")), ["Gemini does not take cache pins; pins are ignored for this agent."]);
    assert.notEqual(await a.eval(`getComputedStyle(document.querySelector(${q(inGets("[data-test=gets-problem]"))})).color`), "rgb(211, 95, 95)");
    assert.equal(await shown("conversation-pin"), "5 m (default)");
    assert.deepEqual(await notesOf("conversation-pin"), ["not sent: Gemini takes no cache pins"]);
    await a.eval(`document.querySelector(${q(inGets(".cx-gets-scroll"))}).scrollTop = 0`);
    await closeUp("what-it-gets-not-sent", inGets(".cx-gets-scroll"), 4);
    // Only the default conversation pin left: no problem at all (it is not sent, and the marks say so).
    await call("PUT", `/environments/${environmentId}/wires/${whole}/pin`, { pin: null });
    await a.waitFor(`document.querySelector(${q(inGets("[data-test=gets-problem]"))}) === null`, "no pin problem");
    assert.equal(await a.eval(`document.querySelector(${q(inGets(".cx-gets-problems-list"))}).hidden`), true);
    // Back to the fake provider, Gemini off again.
    await call("PUT", `/modules/${writer}/settings`, { settings: { provider: "fake", model: "fake-model", effort: "high" } });
    await call("PUT", "/settings", { providers: { gemini: { signIn: "off" } } });
    await a.waitFor(`document.querySelector(${q(inWriter("[data-field=model] .cx-pick-text"))}).textContent === "Fake model"`, "the fake model again");
  }, /status of (409|502)[^)]*\) http:\/\/127\.0\.0\.1:\d+\/providers\/gemini\/models$/);
}
