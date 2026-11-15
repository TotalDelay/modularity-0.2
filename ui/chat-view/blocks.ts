/// <reference lib="dom" />
// The inside of each block of the chat: a message (yours, the agent's, tool results, the app's), a call
// that left no answer, the answer streaming in, the wait before trying again, an error, a queued message.
// Every block is a row: a small label in the left gutter, the content on the right. Text goes in as text.
import { el } from "../lib/dom.ts";
import { markdownElement } from "../lib/markdown.ts";
import type { Message, MessagePart } from "../../providers/types.ts";
import type { ChatBlock, ToolRun } from "./logic.ts";
import { durationText, outcomeText, secondsLeft, senderLabel, timeText } from "./logic.ts";

export type BlockActions = {
  sessionId: string;
  sendNow(): void;
  cancelTool(callId: string): void;
  /** Ends the usage-limit wait now. */
  carryOn(): void;
  setCarryOnAtReset(on: boolean): void;
};

/** A block's content and, for blocks that count time, what updates it each second. */
export type BlockContent = { gutter: HTMLElement; body: HTMLElement; tick?(now: number): void };

export function gutter(label: string, fact?: string, kind?: string): HTMLElement {
  return el("div", { class: `ch-gut${kind ? ` ch-gut-${kind}` : ""}` }, el("span", { class: "lbl" }, label), fact ? el("span", { class: "ch-gut-fact" }, fact) : null);
}

function imageSource(sessionId: string, path: string): string {
  const name = path.startsWith("images/") ? path.slice("images/".length) : path;
  return `/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(name)}`;
}

function pictures(sessionId: string, parts: MessagePart[]): HTMLElement | null {
  const images = parts.filter((part) => part.type === "image");
  if (images.length === 0) return null;
  return el("div", { class: "ch-pics" }, ...images.map((image, n) =>
    el("a", { href: imageSource(sessionId, image.path), target: "_blank", rel: "noopener", title: `Picture ${n + 1}: open it in full` },
      el("img", { class: "ch-pic", src: imageSource(sessionId, image.path), alt: `picture ${n + 1}` }))));
}

function textOfParts(parts: { type: string; text?: string }[]): string {
  return parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
}

function messageBody(sessionId: string, message: Message): HTMLElement {
  const body = el("div", { class: "ch-body" });
  if (message.role === "user") {
    const texts = message.content.filter((part) => part.type === "text");
    texts.forEach((part, index) => body.append(el("div", { class: `ch-user-text${index > 0 ? " ch-joined" : ""}` }, part.text)));
    for (const part of message.content) {
      if (part.type !== "toolResult") continue;
      const words = textOfParts(part.content);
      body.append(el("details", { class: `ch-tool${part.isError ? " ch-tool-bad" : ""}` },
        el("summary", {}, el("span", { class: "ch-tool-name" }, part.isError ? "Tool result (error)" : "Tool result"), el("span", { class: "ch-tool-id" }, part.callId)),
        el("pre", { class: "ch-tool-text" }, words === "" ? "(no text)" : words)));
    }
    const pics = pictures(sessionId, message.content);
    if (pics) body.append(pics);
    return body;
  }
  for (const part of message.content) {
    if (part.type === "thinking") {
      body.append(el("details", { class: "ch-think" }, el("summary", {}, "Thinking"), el("div", { class: "ch-think-text" }, part.text)));
    } else if (part.type === "text") {
      body.append(markdownElement(part.text, "ch-prose"));
    } else if (part.type === "toolCall") {
      body.append(el("details", { class: "ch-tool" },
        el("summary", {}, el("span", { class: "ch-tool-name" }, `Tool: ${part.name}`), el("span", { class: "ch-tool-id" }, part.id)),
        el("pre", { class: "ch-tool-text" }, JSON.stringify(part.input, null, 2))));
    }
  }
  const pics = pictures(sessionId, message.content);
  if (pics) body.append(pics);
  if (body.childElementCount === 0) body.append(el("div", { class: "ch-faint" }, "(an empty answer)"));
  return body;
}

function runningTools(tools: ToolRun[], actions: BlockActions): { element: HTMLElement; tick(now: number): void } | null {
  if (tools.length === 0) return null;
  const seconds = new Map<string, HTMLElement>();
  const list = el("div", { class: "ch-running" }, ...tools.map((tool) => {
    const clock = el("span", { class: "ch-clock" });
    seconds.set(tool.callId, clock);
    const cancel = el("button", { class: "ui-btn ch-small", type: "button" }, "Cancel");
    cancel.addEventListener("click", () => actions.cancelTool(tool.callId));
    return el("div", { class: "ch-running-tool" }, el("span", { class: "ch-tool-name" }, `Running ${tool.name}`), clock, cancel);
  }));
  return {
    element: list,
    tick(now) {
      for (const tool of tools) {
        const clock = seconds.get(tool.callId);
        if (clock) clock.textContent = `${Math.max(0, Math.round((now - tool.startedAt) / 1000))} s`;
      }
    },
  };
}

/** Builds what a block shows; the call footer under an answer is added by the chat. */
export function blockContent(block: ChatBlock, actions: BlockActions, tools: ToolRun[]): BlockContent {
  switch (block.kind) {
    case "message": {
      const label = senderLabel(block.message, block.meta);
      const kind = block.message.role === "assistant" ? "agent" : label === "You" ? "you" : "app";
      return { gutter: gutter(label, block.meta ? timeText(block.meta.at, Date.now()) : undefined, kind), body: messageBody(actions.sessionId, block.message) };
    }
    case "call": {
      const words = outcomeText(block.call.outcome) ?? "ended";
      return {
        gutter: gutter(`Call ${block.call.number}`, undefined, "app"),
        body: el("div", { class: "ch-body" }, el("div", { class: "ch-faint" }, `This call left no answer: ${words}.`)),
      };
    }
    case "live": {
      const live = block.live;
      const clock = el("span", { class: "ch-gut-fact" });
      const gut = el("div", { class: "ch-gut ch-gut-agent" }, el("span", { class: "lbl ch-working", "data-test": "working" }, el("i", { class: "ch-sq" }), "Working"), clock);
      const body = el("div", { class: "ch-body ch-live", "data-test": "live" });
      if (live?.thinking) body.append(el("div", { class: "ch-think-live" }, live.thinking));
      if (live?.text) {
        const prose = markdownElement(`${live.partial ? "…" : ""}${live.text}`, "ch-prose");
        (prose.lastElementChild ?? prose).append(el("span", { class: "ch-cursor" }, "▍"));
        body.append(prose);
      } else if (!live?.thinking) {
        body.append(el("div", { class: "ch-faint" }, live ? "Waiting for the first words of the answer…" : tools.length ? "" : "Sending…"));
      }
      for (const tool of live?.tools ?? []) body.append(el("div", { class: "ch-faint" }, `Asks for the tool ${tool.name}`));
      const running = runningTools(tools.filter((tool) => tool.finished === null), actions);
      if (running) body.append(running.element);
      const started = live?.startedAt ?? Date.now();
      return {
        gutter: gut, body,
        tick(now) {
          clock.textContent = `${Math.max(0, Math.round((now - started) / 1000))} s`;
          running?.tick(now);
        },
      };
    }
    case "waiting": {
      const left = el("b", { class: "ch-wait-left" });
      const now = el("button", { class: "ui-btn ch-small", type: "button" }, "Try now");
      now.addEventListener("click", () => actions.sendNow());
      const body = el("div", { class: "ch-body ch-notice ch-notice-wait", "data-test": "waiting" },
        el("div", { class: "ch-notice-line" }, el("span", {}, "Trying again in ", left, ` (attempt ${block.attempt + 1}).`), now),
        el("div", { class: "ch-notice-text" }, block.reason));
      return {
        gutter: gutter("Waiting", undefined, "wait"), body,
        tick(time) { left.textContent = `${secondsLeft(block.until, time)} s`; },
      };
    }
    case "limit": {
      const { limit } = block;
      const left = el("b", { class: "ch-wait-left" });
      const carryOn = el("button", { class: "ui-btn ch-small", type: "button", "data-test": "carry-on" }, "Carry on now");
      carryOn.addEventListener("click", () => actions.carryOn());
      const by = el("button", { class: `ch-switch${block.carryOnAtReset ? " on" : ""}`, type: "button", "data-test": "carry-on-at-reset" },
        "Carry on by itself after the reset", el("em", {}, block.carryOnAtReset ? "On" : "Off"));
      by.addEventListener("click", () => actions.setCarryOnAtReset(!block.carryOnAtReset));
      const resets = `${timeText(limit.until, Date.now())}${limit.untilFrom === "guess" ? " (a guess: the provider named no time)" : ""}`;
      const body = el("div", { class: "ch-body ch-notice ch-notice-wait", "data-test": "limit" },
        el("div", { class: "ch-notice-line" }, el("span", {}, "The usage limit is reached. It resets in ", left, `, at ${resets}.`), carryOn),
        el("div", { class: "ch-notice-text" }, limit.reason),
        el("div", { class: "ch-notice-line" }, by,
          el("span", { class: "ch-faint" }, limit.carryOnAt ? `It carries on at ${timeText(limit.carryOnAt, Date.now())}.` : "It waits for you; words you send are queued.")));
      return {
        gutter: gutter("Usage limit", undefined, "wait"), body,
        tick(time) { left.textContent = durationText(limit.until - time); },
      };
    }
    case "error":
      return {
        gutter: gutter("Error", undefined, "error"),
        body: el("div", { class: "ch-body ch-notice ch-notice-error", role: "alert", "data-test": "chat-error" }, el("div", { class: "ch-notice-text" }, block.text)),
      };
    case "queued": {
      const now = el("button", { class: "ui-btn ch-small", type: "button", "data-test": "send-now" }, "Send now");
      now.addEventListener("click", () => actions.sendNow());
      return {
        gutter: gutter("Queued", undefined, "queued"),
        body: el("div", { class: "ch-body ch-queued", "data-test": "queued" },
          el("div", { class: "ch-user-text" }, block.text),
          block.pictures ? el("div", { class: "ch-faint" }, block.pictures === 1 ? "and 1 picture" : `and ${block.pictures} pictures`) : null,
          el("div", { class: "ch-queued-line" }, el("span", { class: "ch-faint" }, "Goes in when the agent's current step ends."), now)),
      };
    }
  }
}
