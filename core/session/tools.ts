// Running the tool calls of one step: side by side, each with its own cancel, results in call order.
// A thrown error becomes "ERROR: <message>"; a tool not offered answers that it is not available here and never runs.
// Stop and cancel end a call's signal; a tool that does not end within the grace time is answered for it.

import { messageOf } from "../storage/format-file.ts";
import { saveImage } from "./files.ts";
import { STOPPED_TEXT, errorResult } from "./history.ts";
import { cutReason, publishFor } from "./live.ts";
import type { Changes, LiveSession } from "./live.ts";
import type { ImagePart, TextPart, ToolCallPart, ToolResultPart } from "../../providers/types.ts";
import type { Tool, ToolOutput } from "./types.ts";

type Ran = { kind: "value"; value: ToolOutput } | { kind: "thrown"; error: unknown } | { kind: "cut" };

/** How long a cancelled or stopped tool may take to answer by itself before it is answered for. */
export const DEFAULT_TOOL_GRACE_MS = 3000;

/** Runs all calls of one step; null when the app shut down meanwhile (the results are then not stored). */
export async function runToolCalls(
  live: LiveSession, changes: Changes, calls: ToolCallPart[], offered: Tool[], assistantIndex: number, graceMs: number,
): Promise<ToolResultPart[] | null> {
  const results = await Promise.all(calls.map((call) => runOne(live, changes, call, offered, assistantIndex, graceMs)));
  if (cutReason(live) === "shutdown") return null;
  return results;
}

async function runOne(
  live: LiveSession, changes: Changes, call: ToolCallPart, offered: Tool[], assistantIndex: number, graceMs: number,
): Promise<ToolResultPart> {
  const started = Date.now();
  const control = new AbortController();
  live.toolAborts.set(call.id, control);
  publishFor(changes, live, { type: "tool.started", index: assistantIndex, callId: call.id, name: call.name, input: call.input });
  let result: ToolResultPart;
  const tool = offered.find((candidate) => candidate.name === call.name);
  if (!tool) {
    result = errorResult(call.id, `ERROR: tool ${call.name} is not available here`);
  } else if (cutReason(live) === "stop" || cutReason(live) === "shutdown") {
    result = errorResult(call.id, STOPPED_TEXT);
  } else {
    const ran = await runWithGrace(tool, call, live, control, graceMs);
    if (cutReason(live) === "stop" || cutReason(live) === "shutdown") result = errorResult(call.id, STOPPED_TEXT);
    else if (ran.kind === "thrown") result = errorResult(call.id, `ERROR: ${messageOf(ran.error)}`);
    else if (ran.kind === "cut") {
      const seconds = Math.round((Date.now() - started) / 1000);
      result = errorResult(call.id, `Cancelled by the user after ${seconds} s; carry on without it or try another way.`);
    } else {
      try {
        result = await toResult(live, changes, call.id, ran.value);
      } catch (error) {
        result = errorResult(call.id, `ERROR: ${messageOf(error)}`);
      }
    }
  }
  live.toolAborts.delete(call.id);
  publishFor(changes, live, {
    type: "tool.finished", index: assistantIndex, callId: call.id, name: call.name, isError: result.isError === true,
    ms: Date.now() - started, preview: previewOf(result),
  });
  return result;
}

/** Runs the tool; once its signal ends, it has graceMs to answer before the run counts as cut. */
function runWithGrace(tool: Tool, call: ToolCallPart, live: LiveSession, control: AbortController, graceMs: number): Promise<Ran> {
  return new Promise<Ran>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ran: Ran) => {
      if (timer) clearTimeout(timer);
      resolve(ran); // a later answer of a tool that was already answered for is not used
    };
    control.signal.addEventListener("abort", () => {
      timer = setTimeout(() => finish({ kind: "cut" }), graceMs);
    }, { once: true });
    let running: Promise<ToolOutput>;
    try {
      running = tool.run(structuredClone(call.input), {
        signal: control.signal, sessionId: live.record.id, callId: call.id,
        environmentId: live.record.environmentId, agentModuleId: live.record.agentModuleId,
      });
    } catch (error) {
      finish({ kind: "thrown", error });
      return;
    }
    running.then((value) => finish({ kind: "value", value }), (error: unknown) => finish({ kind: "thrown", error }));
  });
}

/** A tool's output as a result part; pictures it gives are copied into the session's images. */
async function toResult(live: LiveSession, changes: Changes, callId: string, output: ToolOutput): Promise<ToolResultPart> {
  if (typeof output === "string") {
    const result: ToolResultPart = { type: "toolResult", callId, content: [{ type: "text", text: output }] };
    if (output.startsWith("ERROR")) result.isError = true;
    return result;
  }
  const content: (TextPart | ImagePart)[] = [];
  for (const item of output.content) {
    if (item.type === "text") content.push({ type: "text", text: item.text });
    else {
      live.record.images += 1;
      content.push(await saveImage(live.folder, { path: item.path, mediaType: item.mediaType }, live.record.images));
      changes.saved(live);
    }
  }
  const result: ToolResultPart = { type: "toolResult", callId, content };
  if (output.isError) result.isError = true;
  return result;
}

function previewOf(result: ToolResultPart): string {
  return result.content.map((item) => (item.type === "text" ? item.text : `[picture ${item.path}]`)).join("\n").slice(0, 300);
}
