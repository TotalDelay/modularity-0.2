// Fingerprints of what a provider saw before each place in a request, so a later call can tell whether a pin's
// prefix is still exactly the same. A chain: each fingerprint covers everything before it and the item itself.
// Order: the route's own text, the tool definitions, the pieces, then the messages (cache pins on messages are left
// out: they say how long to keep the cache, not what is in it).

import { createHash } from "node:crypto";
import type { Message, Piece, ToolDefinition } from "../../providers/types.ts";

/** The chain after each piece (pieces[i] covers pieces 0..i) and after each message (messages[i] likewise). */
export type RequestChain = { start: string; pieces: string[]; messages: string[] };

const link = (before: string, kind: string, text: string) =>
  createHash("sha256").update(before).update("\0").update(kind).update("\0").update(text).digest("hex");

export function requestChain(routeTexts: readonly string[], tools: readonly ToolDefinition[], pieces: readonly Piece[], messages: readonly Message[]): RequestChain {
  let chain = createHash("sha256").update("modularity request 1").digest("hex");
  for (const text of routeTexts) chain = link(chain, "route", text);
  chain = link(chain, "tools", JSON.stringify(tools));
  const start = chain;
  const atPieces: string[] = [];
  for (const piece of pieces) {
    chain = link(chain, "piece", piece.text);
    atPieces.push(chain);
  }
  const atMessages: string[] = [];
  for (const message of messages) {
    chain = link(chain, "message", JSON.stringify({ role: message.role, content: message.content }));
    atMessages.push(chain);
  }
  return { start, pieces: atPieces, messages: atMessages };
}
