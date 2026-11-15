// Turns a ProviderRequest into the body of one Claude Messages request.
// - The system part is the route's own blocks (none on the official route), then one block per
//   piece, in exactly the given order. A cache mark goes on a block only where its piece carries a
//   cachePin. Nothing else is added: no text of our own, no cache mark on the messages.
// - Messages keep their order and parts. Thinking without a signature is left out (Claude refuses
//   it), empty text is left out (Claude refuses it), tool results go first in a user message
//   (Claude requires it), and a message left with nothing is left out.

import fs from "node:fs/promises";
import type { CachePin, ImagePart, Message, MessagePart, Piece, ProviderRequest, TextPart } from "../types.ts";
import { effortFor, thinkingBudgets, type ClaudeModel } from "./models.ts";

/** The most tokens one answer may have. */
export const maxAnswerTokens = 64_000;

/** The prefix that marks a signature as Claude's redacted thinking (its opaque data follows). */
export const redactedPrefix = "redacted:";

type CacheMark = { type: "ephemeral"; ttl: CachePin };
type SystemBlock = { type: "text"; text: string; cache_control?: CacheMark };
type ImageBlock = { type: "image"; source: { type: "base64"; media_type: string; data: string } };
type TextBlock = { type: "text"; text: string };
type ContentBlock =
  | TextBlock
  | ImageBlock
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: (TextBlock | ImageBlock)[]; is_error?: boolean };

/** The body of one Claude Messages request. */
export type ClaudeBody = {
  model: string;
  max_tokens: number;
  stream: true;
  system: SystemBlock[];
  messages: { role: "user" | "assistant"; content: ContentBlock[] }[];
  tools?: { name: string; description: string; input_schema: unknown }[];
  thinking?: { type: "adaptive"; display: "summarized" } | { type: "enabled"; budget_tokens: number };
  output_config?: { effort: string };
  context_management?: { edits: { type: string; keep: string }[] };
};

/** Reads a picture file as base64; replaceable for tests. */
export type ReadImage = (path: string) => Promise<string>;

const readImageFile: ReadImage = async (path) => (await fs.readFile(path)).toString("base64");

const ttlOrder: CachePin[] = ["5m", "1h"];

/** The system part: route blocks, then the pieces in order with cache marks exactly where pinned. */
export function systemBlocks(routeBlocks: string[], pieces: Piece[]): SystemBlock[] {
  const blocks: SystemBlock[] = routeBlocks.map((text) => ({ type: "text", text }));
  let lastPiece: SystemBlock | undefined;
  for (const piece of pieces) {
    if (piece.text === "") {
      // Claude refuses empty blocks. Caching up to an empty piece is caching up to the piece
      // before it, so its pin moves there (the longer time wins if both are pinned).
      if (piece.cachePin && lastPiece) {
        const had = lastPiece.cache_control?.ttl;
        if (had === undefined || ttlOrder.indexOf(piece.cachePin) > ttlOrder.indexOf(had)) {
          lastPiece.cache_control = { type: "ephemeral", ttl: piece.cachePin };
        }
      }
      continue;
    }
    const block: SystemBlock = { type: "text", text: piece.text };
    if (piece.cachePin) block.cache_control = { type: "ephemeral", ttl: piece.cachePin };
    blocks.push(block);
    lastPiece = block;
  }
  return blocks;
}

async function mediaBlock(part: TextPart | ImagePart, readImage: ReadImage): Promise<TextBlock | ImageBlock | undefined> {
  if (part.type === "text") return part.text === "" ? undefined : { type: "text", text: part.text };
  return { type: "image", source: { type: "base64", media_type: part.mediaType, data: await readImage(part.path) } };
}

async function partBlock(part: MessagePart, readImage: ReadImage): Promise<ContentBlock | undefined> {
  switch (part.type) {
    case "text":
    case "image":
      return mediaBlock(part, readImage);
    case "thinking":
      if (!part.signature) return undefined;
      if (part.signature.startsWith(redactedPrefix)) return { type: "redacted_thinking", data: part.signature.slice(redactedPrefix.length) };
      return { type: "thinking", thinking: part.text, signature: part.signature };
    case "toolCall":
      return { type: "tool_use", id: part.id, name: part.name, input: part.input };
    case "toolResult": {
      const content: (TextBlock | ImageBlock)[] = [];
      for (const item of part.content) {
        const block = await mediaBlock(item, readImage);
        if (block) content.push(block);
      }
      return { type: "tool_result", tool_use_id: part.callId, content, ...(part.isError ? { is_error: true } : {}) };
    }
  }
}

async function messageBlocks(messages: Message[], readImage: ReadImage): Promise<ClaudeBody["messages"]> {
  const out: ClaudeBody["messages"] = [];
  for (const message of messages) {
    let content: ContentBlock[] = [];
    for (const part of message.content) {
      const block = await partBlock(part, readImage);
      if (block) content.push(block);
    }
    if (message.role === "user") {
      content = [...content.filter((b) => b.type === "tool_result"), ...content.filter((b) => b.type !== "tool_result")];
    }
    if (content.length > 0) out.push({ role: message.role, content });
  }
  return out;
}

/** Builds the request body. model is what the model list says about the model, if it is known. */
export async function buildBody(
  request: ProviderRequest,
  routeBlocks: string[],
  model: ClaudeModel | undefined,
  readImage: ReadImage = readImageFile,
): Promise<ClaudeBody> {
  const body: ClaudeBody = {
    model: request.model,
    max_tokens: maxAnswerTokens,
    stream: true,
    system: systemBlocks(routeBlocks, request.pieces),
    messages: await messageBlocks(request.messages, readImage),
  };
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }));
  }
  const thinking = model?.thinking ?? "adaptive";
  if (thinking === "adaptive") body.thinking = { type: "adaptive", display: "summarized" };
  if (thinking === "enabled") {
    const budget = Math.min(thinkingBudgets[request.effort] ?? thinkingBudgets.medium ?? 8000, body.max_tokens - 1024);
    if (budget >= 1024) body.thinking = { type: "enabled", budget_tokens: budget };
  }
  // Keep every earlier thinking block, so the cached prefix stays the same from turn to turn.
  if (body.thinking) body.context_management = { edits: [{ type: "clear_thinking_20251015", keep: "all" }] };
  const effort = effortFor(model, request.effort);
  if (effort !== undefined) body.output_config = { effort };
  return body;
}
