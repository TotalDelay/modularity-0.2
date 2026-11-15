// Reads Google's streamed answer (server-sent events) and turns each chunk into provider events.

import { randomUUID } from "node:crypto";
import type { DoneReason, ProviderEvent, RefusalDetails, UsageEvent } from "../types.ts";
import { markSignature } from "./translate.ts";
import type { GeminiError, GeminiPart, GeminiResponse, GeminiUsage } from "./wire.ts";

/**
 * The data of each server-sent event in the body, as text. Stops early (without an error) when
 * the signal aborts; the caller checks the signal afterwards.
 */
export async function* sseData(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<string> {
  const reader = body.getReader();
  const onAbort = () => {
    reader.cancel().catch((problem: unknown) => {
      // The stream is being dropped because of the abort; a failure to cancel changes nothing.
      void problem;
    });
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  const dataOf = (frame: string) =>
    frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const data = dataOf(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (data.trim()) yield data;
      }
    }
    if (signal.aborted) return;
    buffer += decoder.decode();
    const data = dataOf(buffer.replace(/\r\n/g, "\n"));
    if (data.trim()) yield data;
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/** Finish reasons that mean the model declined or was stopped by Google's content rules. */
const refusedReasons = new Set([
  "SAFETY", "RECITATION", "LANGUAGE", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY",
]);

/** Finish reasons that mean the model made a tool call that could not be used. */
const brokenCallReasons = new Set(["MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS"]);

/** Refusal details without the fields Google left out. */
function dropEmpty(refusal: RefusalDetails): RefusalDetails {
  return {
    ...(refusal.category ? { category: refusal.category } : {}),
    ...(refusal.explanation ? { explanation: refusal.explanation } : {}),
    raw: refusal.raw,
  };
}

/** Collects what a whole answer said, chunk by chunk, and decides how it ended. */
export class AnswerReader {
  usage: GeminiUsage | undefined;
  calledTool = false;
  finishReason: string | undefined;
  finishMessage: string | undefined;
  blockReason: string | undefined;
  /** Google's own words on a refusal, passed on with done "refused". */
  refusal: RefusalDetails | undefined;

  /** The events for one chunk, in the order Google sent its parts. */
  read(chunk: GeminiResponse): ProviderEvent[] {
    if (chunk.usageMetadata) this.usage = chunk.usageMetadata;
    const feedback = chunk.promptFeedback;
    if (feedback?.blockReason) {
      this.blockReason = feedback.blockReason;
      this.refusal = { category: feedback.blockReason, explanation: feedback.blockReasonMessage, raw: JSON.stringify(feedback) };
    }
    const candidate = chunk.candidates?.[0];
    if (candidate?.finishReason) this.finishReason = candidate.finishReason;
    if (candidate?.finishMessage) this.finishMessage = candidate.finishMessage;
    if (candidate?.finishReason && refusedReasons.has(candidate.finishReason) && !this.blockReason) {
      const { content: _content, ...finish } = candidate;
      this.refusal = { category: candidate.finishReason, explanation: candidate.finishMessage, raw: JSON.stringify(finish) };
    }
    return (candidate?.content?.parts ?? []).flatMap((part) => this.part(part));
  }

  /** A signature that came on a part of its own (no text): it goes to the next call, if one follows. */
  private heldSignature: string | undefined;

  /** The held signature as a thinking event, when no call came to take it. */
  private release(): ProviderEvent[] {
    const signature = this.heldSignature;
    this.heldSignature = undefined;
    return signature ? [{ type: "thinking", text: "", signature }] : [];
  }

  private part(part: GeminiPart): ProviderEvent[] {
    const signature = part.thoughtSignature ? markSignature(part.thoughtSignature) : undefined;
    if (part.functionCall) {
      this.calledTool = true;
      const call = part.functionCall;
      // An unsigned call takes a signature that came just before it on a part of its own.
      // A call Google made without any signature (the later calls of a parallel set) still gets
      // the mark, with nothing after it, so it is sent back as Google made it: without one.
      const held = signature ? this.release() : [];
      const own = signature ?? this.heldSignature ?? markSignature("");
      this.heldSignature = undefined;
      return [...held, {
        type: "toolCall",
        id: call.id || `call_${randomUUID()}`,
        name: call.name,
        input: call.args ?? {},
        signature: own,
      }];
    }
    const text = part.text ?? "";
    if (!text && !signature) return [];
    const events = this.release();
    if (part.thought) {
      events.push({ type: "thinking", text, ...(signature ? { signature } : {}) });
      return events;
    }
    if (!text) {
      this.heldSignature = signature;
      return events;
    }
    // A signature on a text part ends the thinking before that text; it is sent back on that
    // text (see translate.ts). Other part kinds (code runs, pictures) are not asked for.
    if (signature) events.push({ type: "thinking", text: "", signature });
    events.push({ type: "text", text });
    return events;
  }

  /** What is still held when the stream ends: a lone signature, as a thinking event. */
  finish(): ProviderEvent[] {
    return this.release();
  }

  /**
   * The usage so far as a provider event, in the shared meaning of providers/types.ts: Google's prompt count
   * includes what was read from its cache, so that part is taken out of input and given as cacheRead. Google
   * reports no cache writes (its implicit cache is written for free), so cacheWrite is 0. Output counts the
   * answer and the thinking.
   */
  usageEvent(): UsageEvent | undefined {
    const usage = this.usage;
    if (!usage) return undefined;
    const prompt = (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0);
    const cached = usage.cachedContentTokenCount ?? 0;
    return {
      type: "usage",
      input: Math.max(0, prompt - cached),
      cacheRead: cached,
      cacheWrite: 0,
      output: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
    };
  }

  /** The last event of a stream that ran to its end. */
  endEvent(): ProviderEvent {
    if (this.refusal) return { type: "done", reason: "refused", refusal: dropEmpty(this.refusal) };
    const reason = this.finishReason;
    if (reason !== undefined && brokenCallReasons.has(reason)) {
      const detail = this.finishMessage ? `: ${this.finishMessage}` : "";
      return { type: "error", message: `the model made a tool call that could not be used (${reason})${detail}`, retryable: true };
    }
    // Without a finish reason (the Code Assist route may give none): toolUse after a call, else end.
    let done: DoneReason = this.calledTool ? "toolUse" : "end";
    if (reason === "MAX_TOKENS") done = "maxTokens";
    else if (reason !== undefined && refusedReasons.has(reason)) done = "refused";
    if (done === "refused" && this.refusal) return { type: "done", reason: done, refusal: dropEmpty(this.refusal) };
    return { type: "done", reason: done };
  }
}

/** An error that Google put inside the stream, if the frame is one. */
export function streamError(frame: unknown): GeminiError | undefined {
  if (frame && typeof frame === "object" && "error" in frame) {
    const error = (frame as { error: unknown }).error;
    if (error && typeof error === "object") return error as GeminiError;
  }
  return undefined;
}
