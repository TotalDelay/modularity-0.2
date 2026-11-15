// The provider set-up part of the Chat view walk (walk-chat-view.ts): the sign-in choice and its state, a
// key saved and never shown again, Claude's personal route asking for the login file, Gemini's personal
// route answering "Sign in with Google" in the app's own words. Uses made-up keys and paths only.
import assert from "node:assert/strict";
import path from "node:path";
import type { Page } from "./browser.ts";

type Walk = {
  step(name: string, work: () => Promise<void>, allowProblems?: RegExp): Promise<void>;
  page: Page;
  call<T = Record<string, any>>(method: string, address: string, body?: unknown): Promise<T>;
  /** The test instance's home folder (inside its temp folder). */
  home: string;
  shots: string;
  nextShot(): number;
};

export async function walkProviderSetup({ step, page: a, call, home, shots, nextShot }: Walk): Promise<void> {
  const q = JSON.stringify;
  const text = (selector: string) => a.eval<string>(`document.querySelector(${q(selector)})?.textContent ?? ""`);
  const texts = (selector: string) => a.eval<string[]>(`[...document.querySelectorAll(${q(selector)})].map((e) => e.textContent)`);

  await step("provider set-up: the sign-in choice and its state", async () => {
    await a.click("[data-test=providers-button]");
    await a.waitFor("!document.querySelector('[data-test=providers-panel]').hidden && document.querySelector('[data-provider=claude]')", "the provider panel");
    assert.equal(await text("[data-provider=claude] .ps-state"), "Off");
    assert.equal(await text("[data-provider=gemini] .ps-state"), "Off");
    assert.equal(await text("[data-provider=fake] .ps-state"), "Ready");
    await a.click("[data-provider=claude] [data-choice=official]");
    await a.waitFor("document.querySelector('[data-provider=claude] .ps-state').textContent === 'Not ready'", "Claude's problem");
    assert.equal(await text("[data-provider=claude] [data-test=provider-state]"), (await call<{ provider: { problem: string } }>("GET", "/providers/claude")).provider.problem);
    assert.equal(await text("[data-provider=claude] [data-test=api-key-state]"), "No key is set yet.");
  });

  await step("provider set-up: a key is saved and never shown again", async () => {
    await a.click("[data-provider=claude] [data-test=api-key]");
    await a.type("test-key-not-a-real-one");
    await a.click("[data-provider=claude] [data-test=api-key-save]");
    await a.waitFor("document.querySelector('[data-provider=claude] .ps-state').textContent === 'Ready'", "Claude ready");
    assert.equal(await text("[data-provider=claude] [data-test=api-key-state]"), "A key is set (kept in the data folder).");
    assert.equal(await a.eval("document.querySelector('[data-provider=claude] [data-test=api-key]').value"), "");
    assert.ok(!(await a.eval<string>("document.body.innerHTML")).includes("test-key-not-a-real-one"), "the key is nowhere on the page");
  });

  await step("provider set-up: Claude personal asks for the login file", async () => {
    await a.click("[data-provider=claude] [data-choice=personal]");
    await a.waitFor("!document.querySelector('[data-provider=claude] [data-test=login-file]').closest('[hidden]')", "the login file field");
    assert.equal(await a.eval("document.querySelector('[data-provider=claude] [data-test=login-file]').value"), "");
    assert.match(await a.eval<string>("document.querySelector('[data-provider=claude] [data-test=login-file]').placeholder"), /^~\/\.claude\/\.credentials\.json/);
    assert.match(await text("[data-provider=claude] [data-test=provider-state]"), /No Claude Code login file is set/);
    await a.click("[data-provider=claude] [data-test=login-file]");
    await a.type("not/a/full/path.json");
    await a.click("[data-provider=claude] [data-test=login-file-save]");
    await a.waitFor("document.querySelector('[data-provider=claude] .ps-part:nth-of-type(3) .ui-error:not([hidden])') || [...document.querySelectorAll('[data-provider=claude] .ui-error')].some((e) => !e.hidden)", "the refusal");
    assert.ok((await texts("[data-provider=claude] .ui-error:not([hidden])")).some((t) => t.includes("must be a full path")));
    const missing = path.join(home, "no-login-here.json");
    await a.eval(`(() => { const f = document.querySelector('[data-provider=claude] [data-test=login-file]'); f.focus(); f.select(); })()`);
    await a.type(missing);
    await a.click("[data-provider=claude] [data-test=login-file-save]");
    await a.waitFor(`document.querySelector('[data-provider=claude] [data-test=provider-state]').textContent.includes(${q(missing)})`, "the problem with that file");
  }, /400/);

  await step("provider set-up: Gemini personal, Sign in with Google shows the app's answer", async () => {
    await a.click("[data-provider=gemini] [data-choice=personal]");
    await a.waitFor("!document.querySelector('[data-provider=gemini] [data-test=google-sign-in]').closest('[hidden]')", "the Google button");
    await a.click("[data-provider=gemini] [data-test=google-sign-in]");
    await a.waitFor("!document.querySelector('[data-provider=gemini] [data-test=google-error]').hidden", "the answer");
    assert.match(await text("[data-provider=gemini] [data-test=google-error]"), /GEMINI_PERSONAL_CLIENT_SECRET/);
    await a.shot(path.join(shots, `${String(nextShot()).padStart(2, "0")}a-providers-personal.png`));
    for (const id of ["claude", "gemini"]) {
      await a.click(`[data-provider=${id}] [data-choice=off]`);
      await a.waitFor(`document.querySelector('[data-provider=${id}] .ps-state').textContent === 'Off'`, `${id} off`);
    }
    await a.click("[data-test=providers-close]");
    assert.equal(await a.eval("document.querySelector('[data-test=providers-panel]').hidden"), true);
  }, /409/);
}
