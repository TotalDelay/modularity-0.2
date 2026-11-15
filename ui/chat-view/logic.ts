/// <reference lib="dom" />
// The Chat view's plain rules, kept apart from the drawing so they can be tested in node: how live
// session events change what the chat holds, which blocks the chat shows in which order, the typing
// box's own undo steps, picture tags, the mouse wheel step and the words for states and numbers.
import type { Message } from "../../providers/types.ts";
import type { CallOutcome, CallRecord, CallUsage, LimitWait, MessageMeta, SessionState, SessionSummary, SessionView } from "../../core/session/types.ts";

// ---------------------------------------------------------------- the chat's state

/** What the chat knows about one model call (from the call list, then from call.started / call.ended). */
export type CallInfo = {
  number: number;
  provider: string;
  model: string;
  effort: string;
  messageCount: number;
  outcome: CallOutcome | null;
  usage: CallUsage | null;
};

/** The answer while it streams in. partial: its start came before this page listened. */
export type LiveAnswer = {
  call: number;
  index: number;
  thinking: string;
  text: string;
  tools: { callId: string; name: string }[];
  partial: boolean;
  startedAt: number;
};

/** A tool call that runs (or ran) after an answer. */
export type ToolRun = { callId: string; name: string; startedAt: number; finished: null | { isError: boolean; ms: number; preview: string } };

export type ChatModel = {
  session: SessionSummary | null;
  messages: Message[];
  meta: MessageMeta[];
  calls: Map<number, CallInfo>;
  live: LiveAnswer | null;
  tools: Map<string, ToolRun>;
  /** Sends on their way: the session counts as working meanwhile (it may say "idle" for a moment first). */
  sending: number;
};

export type ChatEvent = { type: string; session?: unknown; [key: string]: unknown };

export function emptyModel(): ChatModel {
  return { session: null, messages: [], meta: [], calls: new Map(), live: null, tools: new Map(), sending: 0 };
}

export function callInfoOf(record: CallRecord): CallInfo {
  return {
    number: record.number, provider: record.provider, model: record.model, effort: record.effort,
    messageCount: record.messages.count, outcome: record.outcome, usage: record.usage,
  };
}

/** A fresh reading of the session replaces what is stored; the streaming answer is kept while it still runs. */
export function applyReading(model: ChatModel, view: SessionView, calls: CallRecord[] | null): void {
  model.session = view.session;
  model.messages = view.messages;
  model.meta = view.meta;
  if (calls) model.calls = new Map(calls.map((record) => [record.number, callInfoOf(record)]));
  dropFinishedLive(model);
}

function dropFinishedLive(model: ChatModel): void {
  const live = model.live;
  if (!live) return;
  if (model.session && model.session.state !== "running" && model.sending === 0) model.live = null;
  else if (model.meta.some((meta) => meta.call === live.call)) model.live = null;
}

/** Events that only add to the streaming answer: never replayed on top of a fresh reading. */
export function isStreamEvent(event: ChatEvent): boolean {
  return event.type === "text.chunk" || event.type === "thinking.chunk" || event.type === "tool.called";
}

/**
 * Applies one live event of the session. Gives "reload" when the event shows that something was missed
 * (a message beyond the end), "changed" when the chat must be drawn again, "same" when nothing changed.
 */
export function applyEvent(model: ChatModel, event: ChatEvent): "changed" | "same" | "reload" {
  switch (event.type) {
    case "session.created":
    case "session.changed": {
      const summary = event.summary as SessionSummary;
      if (model.session && summary.updatedAt < model.session.updatedAt) return "same";
      model.session = summary;
      dropFinishedLive(model);
      return "changed";
    }
    case "message.added":
    case "message.updated": {
      const index = event.index as number;
      if (index > model.messages.length) return "reload";
      model.messages[index] = event.message as Message;
      model.meta[index] = event.meta as MessageMeta;
      dropFinishedLive(model);
      return "changed";
    }
    case "messages.truncated": {
      const length = event.length as number;
      model.messages.length = Math.min(model.messages.length, length);
      model.meta.length = Math.min(model.meta.length, length);
      return "changed";
    }
    case "call.started": {
      const number = event.call as number;
      model.calls.set(number, {
        number, provider: event.provider as string, model: event.model as string, effort: event.effort as string,
        messageCount: event.messageCount as number, outcome: model.calls.get(number)?.outcome ?? null, usage: model.calls.get(number)?.usage ?? null,
      });
      if (model.live?.call !== number) {
        model.live = { call: number, index: event.index as number, thinking: "", text: "", tools: [], partial: false, startedAt: event.at as number };
      }
      return "changed";
    }
    case "call.ended": {
      const number = event.call as number;
      const outcome = event.outcome as CallOutcome;
      const known = model.calls.get(number);
      if (known) {
        known.outcome = outcome;
        known.usage = (event.usage as CallUsage | null) ?? null;
      }
      // A cut (send now) or a failed call keeps nothing of its answer; otherwise the answer replaces the
      // live text when its message arrives (never cleared first: CARRY-OVER U3).
      const dropped = outcome.kind === "error" || (outcome.kind === "cut" && outcome.why !== "stop");
      if (dropped && model.live?.call === number) model.live = null;
      return "changed";
    }
    case "text.chunk":
    case "thinking.chunk": {
      const live = liveFor(model, event);
      if (event.type === "text.chunk") live.text += event.text as string;
      else live.thinking += event.text as string;
      return "changed";
    }
    case "tool.called": {
      const live = liveFor(model, event);
      const callId = event.callId as string;
      if (!live.tools.some((tool) => tool.callId === callId)) live.tools.push({ callId, name: event.name as string });
      return "changed";
    }
    case "tool.started": {
      const callId = event.callId as string;
      if (!model.tools.has(callId)) model.tools.set(callId, { callId, name: event.name as string, startedAt: event.at as number, finished: null });
      return "changed";
    }
    case "tool.finished": {
      const callId = event.callId as string;
      const run = model.tools.get(callId) ?? { callId, name: event.name as string, startedAt: event.at as number, finished: null };
      run.finished = { isError: event.isError as boolean, ms: event.ms as number, preview: event.preview as string };
      model.tools.set(callId, run);
      return "changed";
    }
    default:
      // turn.waiting and turn.error come with a session.changed that carries the same facts.
      return "same";
  }
}

function liveFor(model: ChatModel, event: ChatEvent): LiveAnswer {
  const call = event.call as number;
  if (model.live?.call !== call) {
    model.live = { call, index: event.index as number, thinking: "", text: "", tools: [], partial: true, startedAt: event.at as number };
  }
  return model.live;
}

/** The state the screen shows: while a send is on its way the session counts as working (also in a limit wait it stays waiting). */
export function shownState(model: ChatModel): SessionState | "none" {
  if (!model.session) return "none";
  if (model.sending > 0 && model.session.state !== "waiting_reset") return "running";
  return model.session.state;
}

/** Sends are queued (and Stop is offered) while a turn runs or waits for the usage limit to reset. */
export function isBusy(state: SessionState | "none"): boolean {
  return state === "running" || state === "waiting_reset";
}

// ---------------------------------------------------------------- the blocks of the chat

export type ChatBlock =
  | { key: string; kind: "message"; index: number; message: Message; meta: MessageMeta | undefined; call: CallInfo | null }
  /** A call that left no answer (cut by send now, stopped before any text, or failed). */
  | { key: string; kind: "call"; call: CallInfo }
  | { key: string; kind: "live"; live: LiveAnswer | null }
  | { key: string; kind: "waiting"; reason: string; attempt: number; until: number }
  | { key: string; kind: "error"; text: string }
  /** The provider's usage limit is reached: the session waits for its reset. */
  | { key: string; kind: "limit"; limit: LimitWait; carryOnAtReset: boolean }
  | { key: string; kind: "queued"; position: number; text: string; pictures: number };

/** Everything the chat shows, top to bottom, each with a key that stays the same while it is the same thing. */
export function chatBlocks(model: ChatModel): ChatBlock[] {
  const blocks: ChatBlock[] = [];
  const answered = new Set<number>();
  for (const meta of model.meta) if (meta?.call !== undefined) answered.add(meta.call);
  // Calls without an answer go right after the last message they were sent.
  const orphans = [...model.calls.values()]
    .filter((call) => call.outcome !== null && !answered.has(call.number) && model.live?.call !== call.number)
    .sort((a, b) => a.number - b.number);
  const placeOrphans = (afterCount: number) => {
    while (orphans.length > 0 && orphans[0]!.messageCount <= afterCount) {
      const call = orphans.shift()!;
      blocks.push({ key: `c${call.number}`, kind: "call", call });
    }
  };
  model.messages.forEach((message, index) => {
    const meta = model.meta[index];
    const call = meta?.call !== undefined ? model.calls.get(meta.call) ?? null : null;
    blocks.push({ key: `m${index}`, kind: "message", index, message, meta, call });
    placeOrphans(index + 1);
  });
  placeOrphans(Number.POSITIVE_INFINITY);
  const state = shownState(model);
  const session = model.session;
  // While it waits to try again, the waiting notice says it all (the failed call kept nothing).
  if (state === "running" && !(session?.waiting && !model.live)) blocks.push({ key: "live", kind: "live", live: model.live });
  if (session?.waiting) blocks.push({ key: "waiting", kind: "waiting", ...session.waiting });
  if (state === "error" && session?.error) blocks.push({ key: "error", kind: "error", text: session.error });
  if (state === "waiting_reset" && session?.limit) blocks.push({ key: "limit", kind: "limit", limit: session.limit, carryOnAtReset: session.carryOnAtReset });
  session?.queued.forEach((queued, position) => {
    blocks.push({ key: `q${position}`, kind: "queued", position, text: queued.text, pictures: queued.images.length });
  });
  return blocks;
}

/** Who a message is from, for the gutter. */
export function senderLabel(message: Message, meta: MessageMeta | undefined): string {
  if (message.role === "assistant") return "Agent";
  switch (meta?.from) {
    case "tools": return "Tool results";
    case "app": case "repair": case "recovery": case "stopped": return "App";
    default: return "You";
  }
}

// ---------------------------------------------------------------- words and numbers

const numberFormat = new Intl.NumberFormat("en-US");
export const num = (n: number) => numberFormat.format(n);

export function usageText(usage: CallUsage | null): string {
  if (!usage) return "no usage reported";
  return `${num(usage.input)} in · ${num(usage.cacheRead)} cache read · ${num(usage.cacheWrite)} cache write · ${num(usage.output)} out`;
}

/** How a call ended, in plain words; null for a normal end. */
export function outcomeText(outcome: CallOutcome | null): string | null {
  if (!outcome) return "still running";
  if (outcome.kind === "cut") return outcome.why === "now" ? "cut by Send now" : outcome.why === "stop" ? "stopped" : "cut when the app closed";
  if (outcome.kind === "error") return `failed: ${outcome.message}`;
  if (outcome.reason === "stopped") return "stopped";
  if (outcome.reason === "maxTokens") return "ended at the answer's length limit";
  if (outcome.reason === "refused") return "refused";
  return null;
}

export function secondsLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}

/** A time left in plain words: "45 s", "12 min", "2 h 5 min". */
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

/** "12:41" today, "3 Nov 12:41" earlier. */
export function timeText(at: number, now: number): string {
  const date = new Date(at);
  const today = new Date(now);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (date.toDateString() === today.toDateString()) return time;
  return `${date.getDate()} ${date.toLocaleString("en-GB", { month: "short" })} ${time}`;
}

/** A session's state for the list. */
export function stateWord(session: SessionSummary, sending: boolean): { word: string; kind: "idle" | "running" | "waiting" | "error" } {
  if (session.state === "waiting_reset") return { word: "Usage limit", kind: "waiting" };
  if (session.waiting) return { word: "Waiting", kind: "waiting" };
  if (sending || session.state === "running") return { word: "Working", kind: "running" };
  if (session.state === "error") return { word: "Error", kind: "error" };
  return { word: "Idle", kind: "idle" };
}

// ---------------------------------------------------------------- the typing box

/** The typing box's own undo steps (CARRY-OVER U10). Typing in one go is one step. */
export type Snapshot = { text: string; start: number; end: number };
export type History = {
  current(): Snapshot;
  /** Records the text after a change made by the user. */
  record(next: Snapshot, kind: "type" | "other", at: number): void;
  undo(): Snapshot | null;
  redo(): Snapshot | null;
  /** Text put in by code: a fresh history. */
  reset(next: Snapshot): void;
};

const TYPING_PAUSE_MS = 800;
const HISTORY_LIMIT = 200;

export function createHistory(first: Snapshot): History {
  let now = first;
  let past: Snapshot[] = [];
  let future: Snapshot[] = [];
  let lastKind: "type" | "other" | null = null;
  let lastAt = 0;
  return {
    current: () => now,
    record(next, kind, at) {
      if (next.text === now.text) { now = next; return; }
      const joins = kind === "type" && lastKind === "type" && at - lastAt < TYPING_PAUSE_MS && !/\s$/.test(now.text.slice(0, now.end));
      if (!joins) {
        past.push(now);
        if (past.length > HISTORY_LIMIT) past = past.slice(-HISTORY_LIMIT);
      }
      now = next;
      future = [];
      lastKind = kind;
      lastAt = at;
    },
    undo() {
      const back = past.pop();
      if (!back) return null;
      future.push(now);
      now = back;
      lastKind = null;
      return now;
    },
    redo() {
      const forward = future.pop();
      if (!forward) return null;
      past.push(now);
      now = forward;
      lastKind = null;
      return now;
    },
    reset(next) {
      now = next;
      past = [];
      future = [];
      lastKind = null;
    },
  };
}

export const imageTag = (n: number) => `[image #${n}]`;

/** Takes picture n's tag out of the text and renumbers the later tags (CARRY-OVER U12). */
export function removeImageTag(text: string, n: number): string {
  return text
    .replace(new RegExp(`\\[image #${n}\\] ?`, "g"), "")
    .replace(/\[image #(\d+)\]/g, (whole, digits: string) => {
      const k = Number(digits);
      return k > n ? imageTag(k - 1) : whole;
    });
}

/** A typed command (like /stop) runs in the page and is never sent; null when the text is a message. */
export function commandOf(text: string): string | null {
  const found = /^\/([a-z][a-z-]*)$/.exec(text.trim());
  return found ? found[1]! : null;
}

/** The draft to show: the window's own copy when it was not saved to the app yet, else the app's. */
export function chooseDraft(fromApp: string, kept: { text: string; saved: boolean } | null): string {
  return kept && !kept.saved ? kept.text : fromApp;
}

// ---------------------------------------------------------------- scrolling

/**
 * One mouse wheel notch arrives as one big step: turn it into a share of the box (8 %, never under two
 * rows). Small steps (touchpads) keep their own size: null (CARRY-OVER U8).
 */
export function wheelStep(deltaY: number, deltaMode: number, boxHeight: number, rowHeight: number): number | null {
  if (deltaY === 0) return null;
  if (deltaMode === 0 && Math.abs(deltaY) < 60) return null;
  return Math.sign(deltaY) * Math.max(boxHeight * 0.08, rowHeight * 2);
}

/** At the bottom means within 4 px of it (CARRY-OVER U1). */
export function atBottom(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight <= 4;
}
