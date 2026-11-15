// Turns a ProviderRequest into the body of one Claude Messages request.
// - The system part is the route's own blocks (none on the official route), then one block per
//   piece, in exactly the given order. A cache mark goes only where a piece or a message carries a
//   cachePin (on a message: its last block). Nothing else is added, no text of our own.
// - Claude takes at most 4 cache marks: more pins than that is refused with a message, never dropped.
// - Messages keep their order. Thinking without a signature is left out (Claude refuses it), empty
//   text is left out (Claude refuses it), an assistant message is ordered thinking, text, tool calls,
//   tool results go first in a user message (Claude requires both), and a message left with nothing
//   is left out (rather than sending a placeholder text of our own).
// - Parts another provider made (a session whose agent changed provider, see `provider` on the parts):
//   their thinking is left out (Claude takes back only thinking it signed itself), and their tool calls
//   and results become plain text, "[Called tool X with {...}]" and "[Tool X result]: ...", because Claude
//   refuses a tool call in a conversation with thinking unless it comes with Claude's own thinking.

import fs from "node:fs/promises";
import type { CachePin, ImagePart, Message, MessagePart, Piece, ProviderRequest, TextPart } from "../types.ts";
import { effortFor, thinkingBudgets, type ClaudeModel } from "./models.ts";

/** The most cache marks Claude takes in one request. */
export const maxCacheMarks = 4;

/** The most tokens one answer may have. */
export const maxAnswerTokens = 64_000;

/** The prefix that marks a signature as Claude's redacted thinking (its opaque data follows). */
export const redactedPrefix = "redacted:";

type CacheMark = { type: "ephemeral"; ttl: CachePin };
type SystemBlock = { type: "text"; text: string; cache_control?: CacheMark };
type ImageBlock = { type: "image"; source: { type: "base64"; media_type: string; data: string } };
type TextBlock = { type: "text"; text: string };
type Markable = { cache_control?: CacheMark };
type ContentBlock =
  | (TextBlock & Markable)
  | (ImageBlock & Markable)
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | ({ type: "tool_use"; id: string; name: string; input: unknown } & Markable)
  | ({ type: "tool_result"; tool_use_id: string; content: (TextBlock | ImageBlock)[]; is_error?: boolean } & Markable);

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

/** The provider id this file belongs to; parts with another provider on them were made elsewhere. */
export const claudeId = "claude";

/** Whether Claude made this part. Parts without a provider are taken as Claude's own (core always sets it). */
function madeHere(part: { provider?: string }): boolean {
  return part.provider === undefined || part.provider === claudeId;
}

/** Reads a picture file as base64; replaceable for tests. */
export type ReadImage = (path: string) => Promise<string>;

const readImageFile: ReadImage = async (path) => (await fs.readFile(path)).toString("base64");

const ttlOrder: CachePin[] = ["5m", "1h"];

/** Puts a cache mark on a block; when it has one already, the longer time wins. */
function mark(block: Markable | undefined, pin: CachePin | undefined): void {
  if (block === undefined || pin === undefined) return;
  const had = block.cache_control?.ttl;
  if (had === undefined || ttlOrder.indexOf(pin) > ttlOrder.indexOf(had)) block.cache_control = { type: "ephemeral", ttl: pin };
}

/** The system part: route blocks, then the pieces in order with cache marks exactly where pinned. */
export function systemBlocks(routeBlocks: string[], pieces: Piece[]): SystemBlock[] {
  const blocks: SystemBlock[] = routeBlocks.map((text) => ({ type: "text", text }));
  let lastPiece: SystemBlock | undefined;
  for (const piece of pieces) {
    if (piece.text === "") {
      // Claude refuses empty blocks. Caching up to an empty piece is caching up to the piece
      // before it, so its pin moves there.
      mark(lastPiece, piece.cachePin);
      continue;
    }
    const block: SystemBlock = { type: "text", text: piece.text };
    mark(block, piece.cachePin);
    blocks.push(block);
    lastPiece = block;
  }
  return blocks;
}

async function mediaBlock(part: TextPart | ImagePart, readImage: ReadImage): Promise<TextBlock | ImageBlock | undefined> {
  if (part.type === "text") return part.text === "" ? undefined : { type: "text", text: part.text };
  return { type: "image", source: { type: "base64", media_type: part.mediaType, data: await readImage(part.path) } };
}

/** The tool calls in the messages that another provider made, by id, with their names. */
function foreignCalls(messages: Message[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.content) if (part.type === "toolCall" && !madeHere(part)) found.set(part.id, part.name);
  }
  return found;
}

async function partBlocks(part: MessagePart, foreign: Map<string, string>, readImage: ReadImage): Promise<ContentBlock[]> {
  switch (part.type) {
    case "text":
    case "image": {
      const block = await mediaBlock(part, readImage);
      return block ? [block] : [];
    }
    case "thinking":
      if (!part.signature || !madeHere(part)) return [];
      if (part.signature.startsWith(redactedPrefix)) return [{ type: "redacted_thinking", data: part.signature.slice(redactedPrefix.length) }];
      return [{ type: "thinking", thinking: part.text, signature: part.signature }];
    case "toolCall":
      if (!madeHere(part)) return [{ type: "text", text: `[Called tool ${part.name} with ${JSON.stringify(part.input)}]` }];
      return [{ type: "tool_use", id: part.id, name: part.name, input: part.input }];
    case "toolResult": {
      const content: (TextBlock | ImageBlock)[] = [];
      for (const item of part.content) {
        const block = await mediaBlock(item, readImage);
        if (block) content.push(block);
      }
      const name = foreign.get(part.callId);
      if (name === undefined) {
        return [{ type: "tool_result", tool_use_id: part.callId, content, ...(part.isError ? { is_error: true } : {}) }];
      }
      const words = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      const pictures = content.filter((block) => block.type === "image");
      return [{ type: "text", text: `[Tool ${name} ${part.isError ? "error" : "result"}]: ${words}` }, ...pictures];
    }
  }
}

const isThinking = (b: ContentBlock) => b.type === "thinking" || b.type === "redacted_thinking";

/**
 * The messages. A message's cachePin marks its last block that can carry a mark (thinking cannot);
 * when it has none (or was left out), the mark moves to the nearest block before it, which caches
 * the same or a little less. lastPiece is the last system block of a piece, the nearest before the first message.
 */
async function messageBlocks(messages: Message[], lastPiece: SystemBlock | undefined, readImage: ReadImage): Promise<ClaudeBody["messages"]> {
  const out: ClaudeBody["messages"] = [];
  const foreign = foreignCalls(messages);
  let lastMarkable: Markable | undefined = lastPiece;
  for (const message of messages) {
    let content: ContentBlock[] = [];
    for (const part of message.content) content.push(...await partBlocks(part, foreign, readImage));
    if (message.role === "user") {
      content = [...content.filter((b) => b.type === "tool_result"), ...content.filter((b) => b.type !== "tool_result")];
    } else {
      content = [
        ...content.filter(isThinking),
        ...content.filter((b) => !isThinking(b) && b.type !== "tool_use"),
        ...content.filter((b) => b.type === "tool_use"),
      ];
    }
    for (const block of content) if (!isThinking(block)) lastMarkable = block as Markable;
    mark(lastMarkable, message.cachePin);
    if (content.length > 0) out.push({ role: message.role, content });
  }
  return out;
}

function countMarks(body: ClaudeBody): number {
  let marks = body.system.filter((b) => b.cache_control).length;
  for (const message of body.messages) marks += message.content.filter((b) => "cache_control" in b && b.cache_control).length;
  return marks;
}

/** Builds the request body. model is what the model list says about the model, if it is known. */
export async function buildBody(
  request: ProviderRequest,
  routeBlocks: string[],
  model: ClaudeModel | undefined,
  readImage: ReadImage = readImageFile,
): Promise<ClaudeBody> {
  const system = systemBlocks(routeBlocks, request.pieces);
  const lastPiece = request.pieces.some((piece) => piece.text !== "") ? system.at(-1) : undefined;
  const body: ClaudeBody = {
    model: request.model,
    max_tokens: maxAnswerTokens,
    stream: true,
    system,
    messages: await messageBlocks(request.messages, lastPiece, readImage),
  };
  const marks = countMarks(body);
  if (marks > maxCacheMarks) {
    throw new Error(`Claude takes at most ${maxCacheMarks} cache pins in one request; this one has ${marks}. Remove ${marks - maxCacheMarks}.`);
  }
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
