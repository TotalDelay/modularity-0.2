// Cache pins in the assembled context: where each pin sits, what it covers, and what is wrong with them,
// in plain words. The user places every pin (on a wire, or the agent's conversation pin); nothing here adds one.
// - A wire's pin sits on the last piece the wire delivers (pinFor in assemble.ts places it).
// - The conversation pin goes on the last message of every call (the turn places it); here it is listed last.
// - The provider's rules (Provider.cacheRules) decide what is a problem. Problems with blocksCall make the turn
//   refuse the call with exactly the same words, so no pin is ever dropped silently.

import { createHash } from "node:crypto";
import type { CachePin, CacheRules, Piece, Provider } from "../../providers/types.ts";
import type { AgentModuleSettings, ConversationPin } from "../storage/types.ts";
import { conversationPinOf } from "../storage/types.ts";
import type { PieceReport, PinProblem, PinReport, PinsReport, WireReport } from "./types.ts";

/** What the pins of one agent are checked against: its provider (when set up) and model. */
export type PinContext = {
  provider: { id: string; label: string };
  model: string;
  /** False when the agent's provider is not set up in this app, so its rules cannot be asked. */
  providerKnown: boolean;
  /** The provider's rules for this model; undefined when it takes no pins (or is not known). */
  rules: CacheRules | undefined;
  conversationPin: ConversationPin;
  /** True when the agent has no conversation pin setting of its own and gets the default. */
  conversationPinFromDefault: boolean;
};

/** The pin context of an agent, from its settings and its provider (undefined when not set up). */
export function pinContextOf(settings: AgentModuleSettings, provider: Provider | undefined): PinContext {
  return {
    provider: { id: settings.provider, label: provider?.label ?? settings.provider },
    model: settings.model,
    providerKnown: provider !== undefined,
    rules: provider?.cacheRules?.(settings.model),
    conversationPin: conversationPinOf(settings),
    conversationPinFromDefault: settings.conversationPin === undefined,
  };
}

/** How a pin time reads: "5 m", "1 h". */
export function pinWords(pin: CachePin): string {
  return pin === "5m" ? "5 m" : "1 h";
}

/** How long a pin keeps the cache, in ms. */
export function pinMs(pin: CachePin): number {
  return pin === "5m" ? 5 * 60_000 : 60 * 60_000;
}

/**
 * A fingerprint of the piece texts up to and including each piece: entry i covers pieces 0..i. Only the texts count
 * (the model sees nothing else of a piece), so a renamed module keeps its fingerprint and an edited file does not.
 */
export function pieceFingerprints(pieces: readonly Piece[]): string[] {
  const out: string[] = [];
  let chain = createHash("sha256").update("modularity pieces 1").digest("hex");
  for (const piece of pieces) {
    chain = createHash("sha256").update(chain).update("\0").update(piece.text).digest("hex");
    out.push(chain);
  }
  return out;
}

/** The fingerprint of no pieces at all (what the conversation pin covers before its messages when nothing is wired). */
export const NO_PIECES = createHash("sha256").update("modularity pieces 1").digest("hex");

/** Where a piece is, in plain words: `"notes.md" of "Notes"`, or `lines 3 to 9 of "notes.md" of "Notes"`. */
function placeWords(wire: WireReport, piece: PieceReport): string {
  const label = wire.source.found ? wire.source.label : wire.source.id;
  const lines = piece.lines ? `lines ${piece.lines.from} to ${piece.lines.to} of ` : "";
  return `${lines}"${piece.path}" of "${label}"`;
}

/** A pin as named in problems: `the 5 m pin after "notes.md" of "Notes"` or `the conversation pin (5 m)`. */
function pinName(pin: PinReport): string {
  return pin.kind === "conversation" ? `the conversation pin (${pinWords(pin.pin)})` : `the ${pinWords(pin.pin)} pin after ${pin.after}`;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The pins of an assembled context, in the order sent, with their problems. */
export function reportPins(pieces: readonly Piece[], wires: readonly WireReport[], context: PinContext): PinsReport {
  const fingerprints = pieceFingerprints(pieces);
  const tokensUpTo: number[] = [];
  let running = 0;
  const pieceLines = wires.flatMap((wire) => wire.pieces.map((piece) => ({ wire, piece })));
  for (const { piece } of pieceLines) {
    running += piece.estimatedTokens;
    tokensUpTo[piece.index] = running;
  }
  const takes = context.rules !== undefined;
  const list: PinReport[] = [];
  for (const { wire, piece } of pieceLines) {
    if (!piece.cachePin) continue;
    list.push({
      kind: "wire", wireId: wire.wireId, pin: piece.cachePin, afterPiece: piece.index, after: placeWords(wire, piece),
      coversTokens: tokensUpTo[piece.index] ?? 0, plusConversation: false, sent: takes,
      piecesFingerprint: fingerprints[piece.index] ?? NO_PIECES, warmth: [],
    });
  }
  if (context.conversationPin !== "off") {
    list.push({
      kind: "conversation", wireId: null, pin: context.conversationPin, afterPiece: null, after: "the last message",
      coversTokens: running, plusConversation: true, sent: takes, piecesFingerprint: fingerprints.at(-1) ?? NO_PIECES, warmth: [],
    });
  }

  const problems: PinProblem[] = [];
  const problem = (code: PinProblem["code"], wireId: string | null, message: string, blocksCall: boolean) =>
    problems.push({ code, wireId, message, blocksCall });
  for (const wire of wires) {
    for (const found of wire.problems) if (found.code === "pin-caches-nothing") problem(found.code, wire.wireId, found.message, false);
  }
  const label = context.provider.label;
  if (list.length > 0 && !context.providerKnown) {
    problem("pins-unchecked", null,
      `The provider "${context.provider.id}" is not set up in this app, so the cache pins cannot be checked against its rules; they are checked before every call.`, false);
  } else if (!takes && list.some((pin) => pin.kind === "wire" || !context.conversationPinFromDefault)) {
    // Only pins the user placed himself: a default conversation pin on a provider without pins is no problem
    // (the screen still shows it as not sent).
    problem("pins-ignored", null, `${label} does not take cache pins; pins are ignored for this agent.`, false);
  }
  const rules = context.rules;
  if (rules && list.length > 0) {
    if (list.length > rules.most) {
      const onWires = list.filter((pin) => pin.kind === "wire").length;
      const parts = [onWires > 0 ? plural(onWires, "on a wire", "on wires") : "", list.length > onWires ? "the conversation pin" : ""]
        .filter((part) => part !== "").join(" and ");
      const extra = list.length - rules.most;
      problem("too-many-pins", null,
        `${label} takes at most ${rules.most} cache pins in one request; this agent has ${list.length} (${parts}). ` +
          `Calls are refused until ${extra} ${extra === 1 ? "is" : "are"} removed; with the first ${rules.most} kept, ` +
          `${extra === 1 ? "this one would" : "these would"} not be sent: ${list.slice(rules.most).map(pinName).join(", ")}.`, true);
    }
    if (rules.longerFirst) {
      list.forEach((pin, at) => {
        if (pin.pin !== "1h") return;
        const shorter = list.slice(0, at).find((earlier) => earlier.pin === "5m");
        if (!shorter) return;
        problem("pin-order", pin.wireId,
          `${capital(pinName(pin))} comes after ${pinName(shorter)}; ${label} takes longer pins first (every 1 h pin before any 5 m pin), ` +
            `so calls are refused until it is moved up or made 5 m.`, true);
      });
    }
    for (const pin of list) {
      if (pin.kind !== "wire" || pin.coversTokens >= rules.minimumTokens) continue;
      problem("pin-too-short", pin.wireId, rules.minimumKnown
        ? `${capital(pinName(pin))} covers about ${plural(pin.coversTokens, "token", "tokens")}; ${label} caches only from ${rules.minimumTokens} tokens on for this model, so this pin caches nothing.`
        : `${capital(pinName(pin))} covers about ${plural(pin.coversTokens, "token", "tokens")}: probably too short to be cached (${rules.minimumTokens} tokens is used as the smallest ${label} caches; the minimum of "${context.model}" is not known for sure).`,
        false);
    }
  }
  return {
    provider: { ...context.provider }, model: context.model, takesPins: context.providerKnown ? takes : null,
    rules: rules ? { ...rules } : null,
    conversationPin: { pin: context.conversationPin, fromDefault: context.conversationPinFromDefault },
    list, problems,
  };
}

/** The words of the problems that refuse a call, joined; null when the call may go. */
export function refusalOf(pins: PinsReport): string | null {
  const blocking = pins.problems.filter((problem) => problem.blocksCall);
  return blocking.length === 0 ? null : blocking.map((problem) => problem.message).join(" ");
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
