// Helpers for the server's tests only (not used by the app).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startApp } from "./app.ts";
import type { App, AppOptions } from "./app.ts";

// The network of real providers in tests: every request fails at once, so no test can reach a real service.
export const noNetwork: typeof fetch = (input) =>
  Promise.reject(new Error(`tests do not reach the network (asked for ${String(input instanceof Request ? input.url : input)})`));

// Starts an app on a fresh temp data folder and port 0; stops it and removes the folder after the test.
// `prepare` may put files into the data folder before the app opens it; other startApp options pass through.
export async function startTestApp(
  t: { after(fn: () => unknown): void },
  options: { prepare?: (dataDir: string) => void; log?: (line: string) => void } & Partial<Omit<AppOptions, "dataDir" | "port" | "log">> = {},
): Promise<App> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "app-test-"));
  try {
    const { prepare, log, ...more } = options;
    prepare?.(dataDir);
    // Never resumes, never reads this machine's environment (keys, secrets), never reaches the network.
    const app = await startApp({
      resume: false, env: {}, providerFetch: noNetwork, geminiLoginPort: 0, ...more, dataDir, port: 0, log: log ?? (() => {}),
    });
    t.after(async () => {
      await app.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    return app;
  } catch (error) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }
}

// An event without its time (after checking it has one), for exact comparisons.
export function withoutTime(event: Record<string, unknown>): Record<string, unknown> {
  const { at, ...rest } = event;
  if (typeof at !== "number") throw new Error(`The event has no time: ${JSON.stringify(event)}`);
  return rest;
}

export type EventReader = {
  // Waits for the next event that fits; fails after `ms`.
  next(fits?: (event: Record<string, unknown>) => boolean, ms?: number): Promise<Record<string, unknown>>;
  // Resolves when the server ends the stream.
  ended: Promise<void>;
  close(): void;
};

// Opens a live event stream and parses its events as they come.
export async function readEvents(url: string): Promise<EventReader> {
  const abort = new AbortController();
  const response = await fetch(url, { signal: abort.signal });
  if (!response.ok || !response.body) throw new Error(`The event stream answered ${response.status}`);
  const events: Record<string, unknown>[] = [];
  const waiting: (() => void)[] = [];
  const wake = () => { for (const w of waiting.splice(0)) w(); };
  const ended = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let cut;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const data = block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
          if (data) { events.push(JSON.parse(data)); wake(); }
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error;
    }
    wake();
  })();
  let finished = false;
  ended.then(() => { finished = true; wake(); }, () => { finished = true; wake(); });

  async function next(fits: (event: Record<string, unknown>) => boolean = () => true, ms = 3000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const index = events.findIndex(fits);
      if (index >= 0) return events.splice(index, 1)[0]!;
      if (finished) throw new Error("The event stream ended before the event came");
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("No fitting event came in time");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        waiting.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  return { next, ended, close: () => abort.abort() };
}

// Waits until `check` returns true; fails after `ms`.
export async function waitUntil(check: () => boolean, ms = 3000, what = "the condition"): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// A JSON request to a running app: the status and the parsed answer.
export async function call(
  url: string,
  method: string,
  address: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const response = await fetch(url + address, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
}

// An environment with an agent (provider "fake") and a context module wired whole into it, made through the routes.
export async function makeChatSetup(url: string, contextText = "Be brief.\n"): Promise<{
  environment: string; agent: string; context: string;
}> {
  const fail = (what: string, answer: { status: number; body: any }) => {
    throw new Error(`${what} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
  };
  const made = await call(url, "POST", "/environments", { name: `Chat ${Math.random().toString(36).slice(2, 8)}` });
  if (made.status !== 201) fail("creating the environment", made);
  const environment = made.body.environment.id as string;
  const modules = `/environments/${environment}/modules`;
  const agent = await call(url, "POST", modules, { kind: "agent", label: "Helper", settings: { provider: "fake", model: "fake-model", effort: "low" } });
  if (agent.status !== 201) fail("creating the agent", agent);
  const context = await call(url, "POST", modules, { kind: "context", label: "Rules" });
  if (context.status !== 201) fail("creating the context", context);
  const file = await call(url, "PUT", `/modules/${context.body.module.id}/file?path=${encodeURIComponent("rules.md")}`, { text: contextText });
  if (file.status !== 200) fail("writing the context file", file);
  const wire = await call(url, "POST", `/environments/${environment}/wires`, {
    from: context.body.module.id, to: agent.body.module.id, delivers: { kind: "whole" },
  });
  if (wire.status !== 201) fail("drawing the wire", wire);
  return { environment, agent: agent.body.module.id, context: context.body.module.id };
}
