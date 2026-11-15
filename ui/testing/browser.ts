// A headless Chromium driven through its remote debugging port, for walking through the page in
// tests: real pointer and key events, page console and errors collected, screenshots.
// Node built-ins only (Node's own WebSocket). Not page code: it runs in node.
//
//   const browser = await launchBrowser({ folder });
//   const page = await browser.newPage(url);
//   await page.click("[data-test=add-module]"); await page.shot("01.png");
//   await browser.close();
//
// Quirks of the headless browser (docs/CARRY-OVER.md X7): it may stop drawing frames after a while,
// so take a screenshot after each step (that draws one); timers run slowly, so wait generously.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const BROWSERS = ["/usr/bin/chromium", "/usr/bin/google-chrome-stable"];
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Message = { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string }; sessionId?: string };

export type Point = { x: number; y: number };
export type Rect = Point & { width: number; height: number; left: number; top: number; right: number; bottom: number };

export type Page = {
  /** Console errors, uncaught exceptions and failed loads seen so far (taken out with takeProblems). */
  takeProblems(): string[];
  goto(url: string): Promise<void>;
  /** Runs an expression in the page and gives its value (promises are awaited). */
  eval<T = unknown>(expression: string): Promise<T>;
  /** Waits until the expression is true in the page; fails with `what` after `ms`. */
  waitFor(expression: string, what: string, ms?: number): Promise<void>;
  rect(selector: string): Promise<Rect>;
  move(x: number, y: number): Promise<void>;
  click(target: string | Point, options?: { count?: number }): Promise<void>;
  doubleClick(target: string | Point): Promise<void>;
  /** Presses at `from`, moves in small steps to `to`, lets go. */
  drag(from: string | Point, to: string | Point, options?: { steps?: number }): Promise<void>;
  /** Turns the mouse wheel over the target (deltaY > 0 scrolls down; one notch of a mouse is about 100–186). */
  wheel(target: string | Point, deltaY: number): Promise<void>;
  type(text: string): Promise<void>;
  key(key: "Enter" | "Escape" | "Tab" | "Backspace", modifiers?: number): Promise<void>;
  /** Ctrl + a letter (say "s"). */
  ctrl(letter: string): Promise<void>;
  /** A screenshot of the page, or only of `clip` (page coordinates, say from rect(), with some room around). */
  shot(file: string, clip?: { left: number; top: number; width: number; height: number }): Promise<string>;
  close(): Promise<void>;
};

export type Browser = { newPage(url: string): Promise<Page>; close(): Promise<void> };

export async function launchBrowser(options: { folder: string; width?: number; height?: number }): Promise<Browser> {
  const width = options.width ?? 1600;
  const height = options.height ?? 1000;
  const executable = BROWSERS.find((file) => fs.existsSync(file));
  if (!executable) throw new Error(`No Chromium or Chrome found (looked for ${BROWSERS.join(", ")})`);
  const profile = path.join(options.folder, "browser-profile");
  fs.mkdirSync(profile, { recursive: true });
  const child: ChildProcess = spawn(executable, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
    "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--disable-gpu", "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  // The browser writes its debugging address on stderr.
  const address = await new Promise<string>((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error(`The browser did not start: ${text.slice(-500)}`)), 15_000);
    child.stderr!.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(text);
      if (found) { clearTimeout(timer); resolve(found[1]!); }
    });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`The browser ended (${code}): ${text.slice(-500)}`)); });
  });

  const socket = new WebSocket(address);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Could not connect to the browser")), { once: true });
  });
  let nextId = 0;
  const waiting = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void; method: string }>();
  const listeners = new Map<string, (message: Message) => void>();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as Message;
    if (message.id !== undefined) {
      const entry = waiting.get(message.id);
      if (!entry) return;
      waiting.delete(message.id);
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result ?? {});
      return;
    }
    if (message.sessionId) listeners.get(message.sessionId)?.(message);
  });
  function send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      // A page stuck in a loop never answers: fail plainly instead of waiting for ever.
      const timer = setTimeout(() => {
        if (waiting.delete(id)) reject(new Error(`${method}: no answer from the browser in 20 s (is the page stuck?)`));
      }, 20_000);
      waiting.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); }, method });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  let usedFirst = false;
  async function newPage(url: string): Promise<Page> {
    // The first page is the browser's own first tab; later ones get their own windows, so none is a
    // background tab whose drawing frames are paused.
    let targetId: string;
    const { targetInfos } = await send("Target.getTargets") as { targetInfos: { targetId: string; type: string; url: string; attached: boolean }[] };
    const blank = usedFirst ? undefined : targetInfos.find((info) => info.type === "page" && info.url === "about:blank");
    if (blank) {
      usedFirst = true;
      targetId = blank.targetId;
    } else {
      targetId = (await send("Target.createTarget", { url: "about:blank", newWindow: true, background: false }) as { targetId: string }).targetId;
    }
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
    const problems: string[] = [];
    listeners.set(sessionId, (message) => {
      const params = message.params ?? {};
      if (message.method === "Runtime.exceptionThrown") {
        const details = params.exceptionDetails as { text: string; exception?: { description?: string } };
        problems.push(`exception: ${details.exception?.description ?? details.text}`);
      }
      if (message.method === "Runtime.consoleAPICalled" && (params.type === "error" || params.type === "warning" || params.type === "assert")) {
        const args = params.args as { value?: unknown; description?: string }[];
        problems.push(`console.${params.type}: ${args.map((arg) => arg.value ?? arg.description).join(" ")}`);
      }
      if (message.method === "Log.entryAdded") {
        const entry = params.entry as { level: string; text: string; url?: string };
        if (entry.level === "error" || entry.level === "warning") problems.push(`log ${entry.level}: ${entry.text} ${entry.url ?? ""}`.trim());
      }
    });
    const call = (method: string, params: Record<string, unknown> = {}) => send(method, params, sessionId);
    await call("Runtime.enable");
    await call("Log.enable");
    await call("Page.enable");
    await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await call("Emulation.setFocusEmulationEnabled", { enabled: true });

    let buttons = 0;
    const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
      call("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, pointerType: "mouse", ...extra });

    async function evaluate<T>(expression: string): Promise<T> {
      const answer = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }) as {
        result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } };
      };
      if (answer.exceptionDetails) throw new Error(`In the page: ${answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text}`);
      return answer.result.value as T;
    }
    async function rect(selector: string): Promise<Rect> {
      const found = await evaluate<Rect | null>(`(() => {
        const e = document.querySelector(${JSON.stringify(selector)});
        if (!e) return null;
        e.scrollIntoView({ block: "nearest", inline: "nearest" });
        const r = e.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, width: r.width, height: r.height, left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      })()`);
      if (!found) throw new Error(`Nothing on the page matches ${selector}`);
      return found;
    }
    // Headless quirk: a page's drawing frames can stall (requestAnimationFrame stops, screenshots hang)
    // until it is brought to the front again. So every action and wait brings its page forward first.
    const toFront = async () => { await call("Page.bringToFront"); };
    const pointOf = async (target: string | Point): Promise<Point> => {
      await toFront();
      return typeof target === "string" ? await rect(target) : target;
    };

    const page: Page = {
      takeProblems: () => problems.splice(0),
      async goto(target) {
        await call("Page.navigate", { url: target });
        await page.waitFor("document.readyState === 'complete'", "the page to load");
        await sleep(300);
      },
      eval: evaluate,
      async waitFor(expression, what, ms = 5000) {
        await toFront();
        const deadline = Date.now() + ms;
        for (;;) {
          if (await evaluate<boolean>(`Boolean(${expression})`)) return;
          if (Date.now() > deadline) throw new Error(`Waited ${ms} ms for ${what}`);
          await sleep(60);
        }
      },
      rect,
      async move(x, y) { await mouse("mouseMoved", x, y); },
      async click(target, clickOptions = {}) {
        const at = await pointOf(target);
        const clickCount = clickOptions.count ?? 1;
        await mouse("mouseMoved", at.x, at.y);
        buttons = 1;
        await mouse("mousePressed", at.x, at.y, { clickCount });
        buttons = 0;
        await mouse("mouseReleased", at.x, at.y, { clickCount });
        await sleep(120);
      },
      async doubleClick(target) {
        const at = await pointOf(target);
        await page.click(at, { count: 1 });
        await page.click(at, { count: 2 });
        await call("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y, buttons: 0 });
      },
      async drag(fromTarget, toTarget, dragOptions = {}) {
        const from = await pointOf(fromTarget);
        const to = await pointOf(toTarget);
        const steps = dragOptions.steps ?? 14;
        await mouse("mouseMoved", from.x, from.y);
        buttons = 1;
        await mouse("mousePressed", from.x, from.y, { clickCount: 1 });
        for (let i = 1; i <= steps; i++) {
          await mouse("mouseMoved", from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
          await sleep(16);
        }
        buttons = 0;
        await mouse("mouseReleased", to.x, to.y, { clickCount: 1 });
        await sleep(250);
      },
      async wheel(target, deltaY) {
        const at = await pointOf(target);
        await mouse("mouseMoved", at.x, at.y);
        await call("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY, pointerType: "mouse" });
        await sleep(250);
      },
      async type(text) { await toFront(); await call("Input.insertText", { text }); await sleep(60); },
      async key(name, modifiers = 0) {
        await toFront();
        const codes = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8 } as const;
        const base = { key: name, code: name, windowsVirtualKeyCode: codes[name], modifiers };
        await call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base, ...(name === "Enter" ? { text: "\r" } : {}) });
        if (name === "Enter") await call("Input.dispatchKeyEvent", { type: "char", ...base, text: "\r" });
        await call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
        await sleep(120);
      },
      async ctrl(letter) {
        await toFront();
        const upper = letter.toUpperCase();
        const base = { key: letter, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), modifiers: 2 };
        await call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
        await call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
        await sleep(120);
      },
      async shot(file, clip) {
        await toFront();
        const area = clip ? { clip: { x: Math.max(0, clip.left), y: Math.max(0, clip.top), width: clip.width, height: clip.height, scale: 1 } } : {};
        const { data } = await call("Page.captureScreenshot", { format: "png", ...area }) as { data: string };
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, Buffer.from(data, "base64"));
        return file;
      },
      async close() {
        listeners.delete(sessionId);
        await send("Target.closeTarget", { targetId });
      },
    };
    await page.goto(url);
    return page;
  }

  async function close(): Promise<void> {
    socket.close();
    if (child.exitCode === null) {
      const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      await Promise.race([ended, sleep(3000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }
  return { newPage, close };
}
