// Reads Claude's streamed answer (server-sent events) and turns it into provider events.
// Text and thinking are passed on as they come; a thinking block's signature is passed on
// unchanged when the block ends; a tool call is passed on only when its arguments are complete.
// The stream always ends with exactly one done or error event.

import type { DoneReason, JsonObject, ProviderEvent, RefusalDetails, UsageEvent } from "../types.ts";
import { redactedPrefix } from "./request.ts";

/** Claude's in-stream error types worth trying again. */
const retryableErrorTypes = new Set(["overloaded_error", "api_error", "rate_limit_error", "timeout_error"]);

const stopReasons: Record<string, DoneReason> = {
  end_turn: "end",
  stop_sequence: "end",
  tool_use: "toolUse",
  max_tokens: "maxTokens",
  model_context_window_exceeded: "maxTokens",
  refusal: "refused",
};

type OpenBlock = { type: string; id: string; name: string; json: string; signature: string };

type ClaudeUsage = {
  input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  output_tokens?: unknown;
};

/** One parsed event from Claude; its shape is checked field by field where it is read. */
// deno-lint-ignore no-explicit-any
type Frame = any;

/** Claude's reasons for a refusal, kept whole (raw) and read where it names them. */
function refusalDetails(details: unknown): RefusalDetails | undefined {
  if (details === undefined || details === null) return undefined;
  const fields = details as { category?: unknown; explanation?: unknown };
  return {
    ...(typeof fields.category === "string" ? { category: fields.category } : {}),
    ...(typeof fields.explanation === "string" ? { explanation: fields.explanation } : {}),
    raw: JSON.stringify(details),
  };
}

function count(value: unknown, before: number): number {
  return typeof value === "number" ? value : before;
}

/** Usage numbers: input counts only input that was neither read from nor written to the cache. */
function updateUsage(usage: UsageEvent, from: ClaudeUsage | undefined): UsageEvent {
  if (!from) return usage;
  return {
    type: "usage",
    input: count(from.input_tokens, usage.input),
    cacheRead: count(from.cache_read_input_tokens, usage.cacheRead),
    cacheWrite: count(from.cache_creation_input_tokens, usage.cacheWrite),
    output: count(from.output_tokens, usage.output),
  };
}

/** Splits a stream of bytes into the data of each server-sent event. */
async function* frames(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (data !== "") yield data;
    }
  }
}

/** Turns Claude's event stream into provider events. */
export async function* readAnswer(body: AsyncIterable<Uint8Array>, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
  const blocks = new Map<number, OpenBlock>();
  let usage: UsageEvent = { type: "usage", input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let stopReason: string | undefined;
  let refusal: RefusalDetails | undefined;
  let brokenToolCall: string | undefined;
  try {
    for await (const data of frames(body)) {
      if (signal.aborted) break;
      let event: Frame;
      try {
        event = JSON.parse(data);
      } catch (error) {
        yield { type: "error", message: `Claude sent an event that is not valid JSON: ${(error as Error).message}`, retryable: true };
        return;
      }
      switch (event.type) {
        case "message_start":
          usage = updateUsage(usage, event.message?.usage);
          yield usage;
          break;
        case "content_block_start": {
          const start = event.content_block ?? {};
          blocks.set(event.index, { type: String(start.type), id: String(start.id ?? ""), name: String(start.name ?? ""), json: "", signature: "" });
          if (start.type === "text" && start.text) yield { type: "text", text: start.text };
          if (start.type === "thinking" && start.thinking) yield { type: "thinking", text: start.thinking };
          if (start.type === "redacted_thinking") yield { type: "thinking", text: "", signature: redactedPrefix + String(start.data ?? "") };
          break;
        }
        case "content_block_delta": {
          const block = blocks.get(event.index);
          const delta = event.delta ?? {};
          if (delta.type === "text_delta") yield { type: "text", text: String(delta.text) };
          else if (delta.type === "thinking_delta") yield { type: "thinking", text: String(delta.thinking) };
          else if (delta.type === "signature_delta" && block) block.signature += String(delta.signature);
          else if (delta.type === "input_json_delta" && block) block.json += String(delta.partial_json);
          break;
        }
        case "content_block_stop": {
          const block = blocks.get(event.index);
          blocks.delete(event.index);
          if (block?.type === "thinking" && block.signature !== "") yield { type: "thinking", text: "", signature: block.signature };
          if (block?.type === "tool_use") {
            let input: unknown;
            try {
              input = block.json === "" ? {} : JSON.parse(block.json);
            } catch {
              input = undefined; // cut off; reported at the end unless the answer ran out of tokens
            }
            if (input !== null && typeof input === "object" && !Array.isArray(input)) {
              yield { type: "toolCall", id: block.id, name: block.name, input: input as JsonObject };
            } else {
              brokenToolCall = block.name;
            }
          }
          break;
        }
        case "message_delta":
          if (typeof event.delta?.stop_reason === "string") stopReason = event.delta.stop_reason;
          refusal = refusalDetails(event.delta?.stop_details ?? event.stop_details) ?? refusal;
          usage = updateUsage(usage, event.usage);
          yield usage;
          break;
        case "message_stop": {
          const reason = stopReason === undefined ? "end" : stopReasons[stopReason];
          if (stopReason === "pause_turn") {
            // Only Claude's own server tools pause a turn, and this provider never sends them.
            yield { type: "error", message: "Claude paused the turn (pause_turn), which this app does not continue", retryable: false };
          } else if (reason === undefined) {
            yield { type: "error", message: `Claude ended with an unknown stop reason "${stopReason}"`, retryable: false };
          } else if (brokenToolCall !== undefined && reason !== "maxTokens") {
            yield { type: "error", message: `Claude sent incomplete arguments for the tool ${brokenToolCall}`, retryable: true };
          } else if (reason === "refused" && refusal !== undefined) {
            yield { type: "done", reason, refusal };
          } else {
            yield { type: "done", reason };
          }
          return;
        }
        case "error": {
          const kind = String(event.error?.type ?? "error");
          yield { type: "error", message: `Claude: ${kind}: ${String(event.error?.message ?? data)}`, retryable: retryableErrorTypes.has(kind) };
          return;
        }
      }
    }
  } catch (error) {
    if (signal.aborted) {
      yield { type: "done", reason: "stopped" };
      return;
    }
    yield { type: "error", message: `The connection to Claude broke: ${(error as Error).message}`, retryable: true };
    return;
  }
  if (signal.aborted) {
    yield { type: "done", reason: "stopped" };
    return;
  }
  yield { type: "error", message: "The connection to Claude closed before the answer was complete", retryable: true };
}
