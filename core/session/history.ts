// Plain functions on the conversation: finding unanswered tool calls, building messages from queued words,
// titles, and gathering what a provider streams into message parts. Nothing here touches files.

import type {
  ImagePart, Message, MessagePart, TextPart, ThinkingEvent, ToolCallEvent, ToolCallPart, ToolResultPart,
} from "../../providers/types.ts";
import type { QueuedMessage } from "./types.ts";

export const DEFAULT_TITLE = "New session";
export const TITLE_FROM_MESSAGE = 70;
export const TITLE_MAX = 120;

/** The words of results the app writes itself. Plain and calm, never about reading a model's thinking (T9). */
export const INTERRUPTED_TEXT = "Interrupted: this call never finished. Check its effect before repeating it.";
export const RESTARTED_TEXT = "Interrupted: the app restarted while this ran. Check its effect before repeating it.";
export const STOPPED_TEXT = "Stopped by the user.";

/** Spaces of any kind collapsed to one, ends trimmed. */
export function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The title a first message gives: its first 70 characters, spaces collapsed; "" when it has no words. */
export function titleFrom(text: string): string {
  return [...collapseSpaces(text)].slice(0, TITLE_FROM_MESSAGE).join("").trim();
}

export function toolCallsOf(message: Message | undefined): ToolCallPart[] {
  if (!message || message.role !== "assistant") return [];
  return message.content.filter((part): part is ToolCallPart => part.type === "toolCall");
}

export function errorResult(callId: string, text: string): ToolResultPart {
  return { type: "toolResult", callId, content: [{ type: "text", text }], isError: true };
}

/** Tool calls left without a result in the message right after them: where they are and which ids. */
export type Unanswered = { assistantIndex: number; callIds: string[] };

export function findUnanswered(messages: Message[]): Unanswered[] {
  const found: Unanswered[] = [];
  messages.forEach((message, index) => {
    const calls = toolCallsOf(message);
    if (calls.length === 0) return;
    const next = messages[index + 1];
    const answered = new Set(
      next?.role === "user" ? next.content.flatMap((part) => (part.type === "toolResult" ? [part.callId] : [])) : [],
    );
    const callIds = calls.map((call) => call.id).filter((id) => !answered.has(id));
    if (callIds.length > 0) found.push({ assistantIndex: index, callIds });
  });
  return found;
}

/** The parts of queued messages, in the order they were sent: each one's pictures, then its words. */
export function queuedParts(queue: QueuedMessage[]): MessagePart[] {
  const parts: MessagePart[] = [];
  for (const item of queue) {
    parts.push(...item.images.map((image) => ({ ...image })));
    if (item.text !== "") parts.push({ type: "text", text: item.text });
  }
  return parts;
}

/** A copy of the messages with every picture path made absolute (stored paths are relative to the session folder). */
export function withImagePaths(messages: Message[], resolvePath: (relative: string) => string): Message[] {
  const fix = (image: ImagePart): ImagePart => ({ ...image, path: resolvePath(image.path) });
  return messages.map((message) => ({
    ...message,
    content: message.content.map((part): MessagePart => {
      if (part.type === "image") return fix(part);
      if (part.type === "toolResult") {
        return { ...part, content: part.content.map((item) => (item.type === "image" ? fix(item) : { ...item })) };
      }
      return structuredClone(part);
    }),
  }));
}

/** Gathers one call's stream into the parts of the answer, in the order streamed. */
export type AnswerGatherer = {
  text(chunk: string): void;
  thinking(event: ThinkingEvent): void;
  toolCall(event: ToolCallEvent): void;
  parts(): MessagePart[];
  /** characters / 4, rounded up, of everything streamed so far (text, thinking, tool input). */
  estimate(): number;
};

export function gatherAnswer(providerId: string): AnswerGatherer {
  const parts: MessagePart[] = [];
  let characters = 0;
  // Thinking without a signature yet stays open, so later chunks join it.
  let openThinking = false;
  return {
    text(chunk) {
      characters += chunk.length;
      openThinking = false;
      const last = parts.at(-1);
      if (last?.type === "text") last.text += chunk;
      else parts.push({ type: "text", text: chunk } satisfies TextPart);
    },
    thinking(event) {
      characters += event.text.length;
      const last = parts.at(-1);
      if (openThinking && last?.type === "thinking") last.text += event.text;
      else parts.push({ type: "thinking", text: event.text, provider: providerId });
      const current = parts.at(-1);
      if (event.signature !== undefined && current?.type === "thinking") current.signature = event.signature;
      openThinking = event.signature === undefined;
    },
    toolCall(event) {
      characters += JSON.stringify(event.input).length;
      openThinking = false;
      const part: ToolCallPart = { type: "toolCall", id: event.id, name: event.name, input: event.input, provider: providerId };
      if (event.signature !== undefined) part.signature = event.signature;
      parts.push(part);
    },
    parts: () => parts,
    estimate: () => Math.ceil(characters / 4),
  };
}
