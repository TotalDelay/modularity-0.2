// The turn: from "a message is waiting for an answer" to "the agent is done". Provider-neutral.
// Before every model call (not once per turn) it reads the agent module, assembles the context, asks for the
// tools, puts queued words in, repairs unanswered tool calls, and keeps a file of exactly what was sent.
// Tool calls of a step run side by side; their results go back in one user message with any queued words.
// Temporary trouble is waited out (2, 4, 8 … 30 s) until it works or the user stops; a refusal or any other
// error ends the turn in state "error" with the words as they came.

import { assembleContext } from "../assembly/assemble.ts";
import type { Store } from "../storage/store.ts";
import { messageOf } from "../storage/format-file.ts";
import { insideFolder, writeCall, writePiece } from "./files.ts";
import {
  INTERRUPTED_TEXT, STOPPED_TEXT, errorResult, findUnanswered, gatherAnswer, queuedParts, toolCallsOf, withImagePaths,
} from "./history.ts";
import { cutReason, publishFor } from "./live.ts";
import type { Changes, LiveSession } from "./live.ts";
import { runToolCalls } from "./tools.ts";
import { thrownTrouble, waitingText } from "./trouble.ts";
import type { ContextAssembly } from "../assembly/types.ts";
import type { ProviderRegistry } from "../../providers/registry.ts";
import type { MessagePart, Provider, ProviderRequest, ToolDefinition } from "../../providers/types.ts";
import type { AgentSettings } from "../storage/types.ts";
import type { CallOutcome, CallRecord, CallUsage, MessageMeta, SessionState, Tool, ToolSource } from "./types.ts";

export type TurnDeps = {
  store: Store;
  providers: ProviderRegistry;
  tools: ToolSource;
  changes: Changes;
  retryDelay: (attempt: number) => number;
  toolGraceMs: number;
};

/** Runs the turn to its end. Never throws: a failure ends the turn in state "error" with its message. */
export async function runTurn(live: LiveSession, deps: TurnDeps): Promise<void> {
  try {
    await loop(live, deps);
  } catch (error) {
    fail(live, deps.changes, messageOf(error));
  } finally {
    live.abortReason = null;
    live.callAbort = null;
    live.wake = null;
  }
}

async function loop(live: LiveSession, deps: TurnDeps): Promise<void> {
  const { changes } = deps;
  setState(live, changes, "running", null);
  let attempt = 0;
  while (true) {
    if (cutReason(live) === "shutdown") return;
    if (cutReason(live) === "stop") return finishStopped(live, changes);
    if (!hasWork(live)) return setState(live, changes, "idle", null);

    const prepared = await prepareCall(live, deps);
    if (cutReason(live) === "shutdown") return;
    if (cutReason(live) === "stop") return finishStopped(live, changes);

    // From here to the call nothing waits, so no message can slip in between what is stored and what is sent.
    takeQueue(live, changes);
    repair(live, changes, INTERRUPTED_TEXT, "repair");
    if (cutReason(live) === "now") live.abortReason = null;
    if (live.messages.at(-1)?.role !== "user") return setState(live, changes, "idle", null);

    const { outcome, parts, number } = await callModel(live, deps, prepared);

    if (outcome.kind === "cut") {
      if (outcome.why === "shutdown") return;
      if (outcome.why === "now") {
        attempt = 0;
        continue; // the partial answer is dropped; the queued words go in at the top
      }
      if (parts.length > 0) changes.add(live, { role: "assistant", content: parts }, "model", number);
      return finishStopped(live, changes);
    }
    if (outcome.kind === "error") {
      if (!outcome.retryable) return fail(live, changes, outcome.message);
      attempt += 1;
      await waitBeforeRetry(live, deps, outcome.message, attempt);
      continue;
    }
    attempt = 0;
    if (outcome.reason === "refused") {
      if (parts.length > 0) changes.add(live, { role: "assistant", content: parts }, "model", number);
      return fail(live, changes, refusalText(prepared.provider, outcome));
    }

    const answerIndex = changes.add(live, { role: "assistant", content: parts }, "model", number);
    const calls = toolCallsOf(live.messages[answerIndex]);
    if (calls.length === 0) {
      if (live.record.queue.length > 0) continue;
      return setState(live, changes, "idle", null);
    }
    const results = await runToolCalls(live, changes, calls, prepared.tools, answerIndex, deps.toolGraceMs);
    if (results === null) return; // the app is shutting down; recovery answers these calls at the next start
    const queued = live.record.queue.splice(0);
    changes.add(live, { role: "user", content: [...results, ...queuedParts(queued)] }, "tools");
  }
}

type Prepared = { provider: Provider; settings: AgentSettings; assembly: ContextAssembly; tools: Tool[] };

/** Everything read fresh for one call: the agent's settings, its provider, the context and the tools. */
async function prepareCall(live: LiveSession, deps: TurnDeps): Promise<Prepared> {
  const { environmentId, agentModuleId, id } = live.record;
  const agent = await deps.store.loadModule(agentModuleId);
  if (agent.kind !== "agent") throw new Error(`"${agent.label}" is not an agent module, so it cannot answer.`);
  const provider = deps.providers.get(agent.settings.provider);
  if (!provider) {
    throw new Error(`The agent "${agent.label}" asks for the provider "${agent.settings.provider}", which this app does not know.`);
  }
  const assembly = await assembleContext(deps.store, environmentId, agentModuleId);
  const source = deps.tools;
  const tools = Array.isArray(source) ? source : await source({ sessionId: id, environmentId, agentModuleId });
  return { provider, settings: agent.settings, assembly, tools: [...tools] };
}

/** One model call: stores its record, streams the answer and publishes it live. The answer is not stored here. */
async function callModel(
  live: LiveSession, deps: TurnDeps, prepared: Prepared,
): Promise<{ outcome: CallOutcome; parts: MessagePart[]; number: number }> {
  const { changes } = deps;
  const { provider, settings, assembly, tools } = prepared;
  live.record.calls += 1;
  const number = live.record.calls;
  changes.saved(live);
  const index = live.messages.length;
  const last = live.messages.at(-1);
  const definitions: ToolDefinition[] = tools.map((tool) => ({
    name: tool.name, description: tool.description, inputSchema: structuredClone(tool.inputSchema),
  }));
  const request: ProviderRequest = {
    model: settings.model,
    effort: settings.effort,
    pieces: structuredClone(assembly.pieces),
    messages: withImagePaths(live.messages, (path) => insideFolder(live.folder, path)),
    tools: definitions,
  };
  // Set up the cancel at once, so stop or send-now during the writes below already reaches this call.
  const control = new AbortController();
  live.callAbort = control;
  const pieces = [];
  for (const piece of assembly.pieces) {
    const stored: CallRecord["pieces"][number] = { sha256: await writePiece(live.folder, piece.text), source: { ...piece.source } };
    if (piece.cachePin) stored.cachePin = piece.cachePin;
    pieces.push(stored);
  }
  const record: CallRecord = {
    number, startedAt: Date.now(), endedAt: null, environmentId: live.record.environmentId,
    agentModuleId: live.record.agentModuleId, provider: provider.id, model: settings.model, effort: settings.effort,
    pieces, tools: definitions, messages: { count: live.messages.length, lastParts: last?.content.length ?? 0 },
    assembly: assembly.report, outcome: null, usage: null, estimatedOutput: 0,
  };
  await writeCall(live.folder, record);
  publishFor(changes, live, {
    type: "call.started", index, call: number, provider: provider.id, model: settings.model, effort: settings.effort,
    totals: assembly.report.totals, problems: assembly.report.problems, messageCount: live.messages.length,
  });

  const gather = gatherAnswer(provider.id);
  let usage: CallUsage | null = null;
  let outcome: CallOutcome | null = null;
  try {
    if (control.signal.aborted) outcome = { kind: "done", reason: "stopped" };
    else {
      for await (const event of provider.send(request, control.signal)) {
        if (event.type === "text") {
          gather.text(event.text);
          publishFor(changes, live, { type: "text.chunk", index, call: number, text: event.text, estimatedOutput: gather.estimate() });
        } else if (event.type === "thinking") {
          gather.thinking(event);
          publishFor(changes, live, {
            type: "thinking.chunk", index, call: number, text: event.text, estimatedOutput: gather.estimate(),
            ...(event.signature === undefined ? {} : { signature: event.signature }),
          });
        } else if (event.type === "toolCall") {
          gather.toolCall(event);
          publishFor(changes, live, { type: "tool.called", index, call: number, callId: event.id, name: event.name, input: event.input });
        } else if (event.type === "usage") {
          usage = { input: event.input, cacheRead: event.cacheRead, cacheWrite: event.cacheWrite, output: event.output };
        } else if (event.type === "done") {
          outcome = event.refusal ? { kind: "done", reason: event.reason, refusal: event.refusal } : { kind: "done", reason: event.reason };
          break;
        } else {
          outcome = { kind: "error", message: event.message, retryable: event.retryable };
          break;
        }
      }
    }
  } catch (error) {
    outcome = { kind: "error", ...thrownTrouble(error) };
  }
  live.callAbort = null;
  outcome ??= { kind: "error", message: `${provider.label}'s answer ended without saying it was done.`, retryable: true };
  const cutBy = live.abortReason;
  if (cutBy && !(outcome.kind === "done" && outcome.reason !== "stopped")) outcome = { kind: "cut", why: cutBy };

  record.endedAt = Date.now();
  record.outcome = outcome;
  record.usage = usage;
  record.estimatedOutput = gather.estimate();
  await writeCall(live.folder, record);
  publishFor(changes, live, {
    type: "call.ended", index, call: number, outcome, usage, estimatedOutput: record.estimatedOutput,
    ms: record.endedAt - record.startedAt,
  });
  return { outcome, parts: gather.parts(), number };
}

/** Waits before trying again, visibly; send-now and stop end the wait early. */
async function waitBeforeRetry(live: LiveSession, deps: TurnDeps, reason: string, attempt: number): Promise<void> {
  const inMs = deps.retryDelay(attempt);
  const until = Date.now() + inMs;
  live.record.waiting = { reason, attempt, until };
  deps.changes.saved(live);
  publishFor(deps.changes, live, { type: "turn.waiting", reason, attempt, inMs, until, text: waitingText(reason, inMs) });
  if (cutReason(live) === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, inMs);
      function done() {
        clearTimeout(timer);
        live.wake = null;
        resolve();
      }
      live.wake = done;
    });
  }
  live.record.waiting = null;
  deps.changes.saved(live);
}

/** Queued words go into the conversation: into the last message when it is the user's, else as a new one. */
export function takeQueue(live: LiveSession, changes: Changes): void {
  const queued = live.record.queue.splice(0);
  if (queued.length === 0) return;
  const parts = queuedParts(queued);
  const last = live.messages.at(-1);
  if (last?.role === "user") {
    last.content.push(...parts);
    changes.updated(live, live.messages.length - 1, "queued words joined");
    changes.saved(live);
  } else {
    changes.add(live, { role: "user", content: parts }, queued[0]?.from ?? "user");
  }
}

/** Every tool call without a result in the next message gets an error result with the given words (T1). */
export function repair(live: LiveSession, changes: Changes, text: string, from: MessageMeta["from"]): void {
  for (const { assistantIndex, callIds } of findUnanswered(live.messages).reverse()) {
    const fills = callIds.map((id) => errorResult(id, text));
    const next = live.messages[assistantIndex + 1];
    if (!next) changes.add(live, { role: "user", content: fills }, from);
    else if (next.role === "user") {
      next.content.unshift(...fills);
      changes.updated(live, assistantIndex + 1, "results for unanswered tool calls put in front");
    } else changes.insert(live, assistantIndex + 1, { role: "user", content: fills }, from);
  }
}

function hasWork(live: LiveSession): boolean {
  return live.record.queue.length > 0 || live.messages.at(-1)?.role === "user" || findUnanswered(live.messages).length > 0;
}

/** After a stop: unanswered calls are answered as stopped, queued words are kept in the conversation, idle. */
function finishStopped(live: LiveSession, changes: Changes): void {
  repair(live, changes, STOPPED_TEXT, "stopped");
  takeQueue(live, changes);
  setState(live, changes, "idle", null);
}

function setState(live: LiveSession, changes: Changes, state: SessionState, error: string | null): void {
  live.record.state = state;
  live.record.error = error;
  live.record.waiting = null;
  changes.saved(live);
}

/** Ends the turn in error. Queued words go into the conversation first, so they are seen and not sent by themselves. */
function fail(live: LiveSession, changes: Changes, message: string): void {
  takeQueue(live, changes);
  setState(live, changes, "error", message);
  publishFor(changes, live, { type: "turn.error", message });
}

/** The refusal in the provider's own words: its category and explanation, then its raw answer. */
function refusalText(provider: Provider, outcome: CallOutcome & { kind: "done" }): string {
  const details = outcome.refusal;
  const why = [details?.category, details?.explanation].filter((part) => part !== undefined && part !== "").join(": ");
  return `${provider.label} refused to answer. Its reason: ${why === "" ? "none given" : why}` +
    `\nExact details: ${details ? details.raw : "none sent"}`;
}
