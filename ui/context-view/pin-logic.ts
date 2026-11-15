/// <reference lib="dom" />
// The plain rules behind the cache pins on the page, kept apart from the drawing so they are tested in
// node: how a pin time and a countdown read, how warm a pin is right now (a countdown that reached zero
// is cold by itself, without asking the app), what a wire's label says about its pin, which pin problems
// show where, and the words of the agent's conversation pin menu. The pins themselves are always the
// user's: nothing here adds one.
import type { CachePin } from "../../providers/types.ts";
import type { PinProblem, PinReport, PinsReport, WarmthReport } from "../../core/assembly/types.ts";
import type { ConversationPin } from "../../core/storage/types.ts";

const numberFormat = new Intl.NumberFormat("en-US");

/** "5 m", "1 h". */
export function pinTime(pin: CachePin): string {
  return pin === "5m" ? "5 m" : "1 h";
}

/** The pin mark drawn on labels and between pieces. */
export const PIN_MARK = "◆";

/** Time left as What it gets says it: "54 m 10 s left", "40 s left". */
export function leftWords(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes} m ${seconds % 60} s left` : `${seconds} s left`;
}

/** Time left as a wire's label says it: "54m", "40s". */
export function shortLeft(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m` : `${seconds}s`;
}

/** One model's warmth as it is now: a warm one whose time is up reads "cold: the time ran out". */
export type WarmthNow = WarmthReport & { leftMs: number | null };

export function warmthNow(report: WarmthReport, now: number): WarmthNow {
  if (report.warm && report.warmUntil !== null && report.warmUntil > now) return { ...report, leftMs: report.warmUntil - now };
  if (report.warm) return { ...report, warm: false, warmUntil: null, state: "expired", words: "cold: the time ran out", leftMs: null };
  return { ...report, leftMs: null };
}

/** A model's name for the screen: its label when the page knows it, else its id. */
export type ModelLabel = (provider: string, model: string) => string;

/** One line per model: "Claude Haiku 5.5 · warm (the provider read it) · 54 m 10 s left", "Fake model · cold: the text changed". */
export function warmthLines(pin: PinReport, label: ModelLabel, now: number): { text: string; warm: boolean }[] {
  return pin.warmth.map((report) => {
    const state = warmthNow(report, now);
    const left = state.leftMs !== null ? ` · ${leftWords(state.leftMs)}` : "";
    return { text: `${label(report.provider, report.model)} · ${state.words}${left}`, warm: state.warm };
  });
}

/** Why a pin is not sent, when it is not: the provider takes none, or is not set up. */
export function notSentWords(pins: PinsReport): string {
  if (pins.takesPins === null) return `not sent: the provider "${pins.provider.id || "none"}" is not set up`;
  return `not sent: ${pins.provider.label || pins.provider.id} takes no cache pins`;
}

/** The head of a pin mark between pieces. */
export function pinMarkHead(pin: PinReport): string {
  if (pin.kind === "conversation") {
    return `Conversation pin ${pinTime(pin.pin)} · on the last message · caches everything above plus the conversation`;
  }
  return `Cache pin ${pinTime(pin.pin)} · caches everything above · about ${numberFormat.format(pin.coversTokens)} token${pin.coversTokens === 1 ? "" : "s"}`;
}

/** What a mark says under its head when no model has a warmth for it yet. */
export const NOT_USED_YET = "not cached yet: no call has sent it";

/**
 * The pin line of a wire's label: its pin (null: none), the warmth word, its reason for hovering (one line per
 * model) and the short state for the pin menu ("warm 54m", "cold: the text changed", "not cached yet", "not sent").
 */
export type LabelPin = { pin: CachePin | null; mark: string; warmth: string; reason: string; state: string; warm: boolean; sent: boolean };

export function labelPin(pins: PinsReport | null, wireId: string, stored: CachePin | null, label: ModelLabel, now: number): LabelPin {
  const report = pins?.list.find((pin) => pin.kind === "wire" && pin.wireId === wireId) ?? null;
  const pin = report?.pin ?? stored;
  if (!pin) return { pin: null, mark: "pin", warmth: "", reason: "", state: "", warm: false, sent: false };
  const mark = `${PIN_MARK} ${pinTime(pin)}`;
  if (!pins || !report) {
    // Stored, but the report has no pin for it (the wire delivers nothing, or the reading is not back yet).
    return { pin, mark, warmth: "", reason: "", state: "", warm: false, sent: false };
  }
  if (!report.sent) {
    const words = notSentWords(pins);
    return { pin, mark, warmth: "not sent", reason: words, state: "not sent", warm: false, sent: false };
  }
  const states = report.warmth.map((item) => ({ item, now: warmthNow(item, now) }));
  const reason = states.length === 0
    ? NOT_USED_YET
    : states.map(({ item, now: state }) => `${label(item.provider, item.model)} · ${state.words}${state.leftMs !== null ? ` · ${leftWords(state.leftMs)}` : ""}`).join("\n");
  const warm = states.find(({ now: state }) => state.warm);
  if (warm && warm.now.leftMs !== null) {
    const words = `warm ${shortLeft(warm.now.leftMs)}`;
    return { pin, mark, warmth: words, reason, state: words, warm: true, sent: true };
  }
  return { pin, mark, warmth: "cold", reason, state: states[0]?.now.words ?? "not cached yet", warm: false, sent: true };
}

/** The pin problems of one wire; blocking ones first. */
export function wirePinProblems(pins: PinsReport | null, wireId: string): PinProblem[] {
  const mine = (pins?.problems ?? []).filter((problem) => problem.wireId === wireId);
  return [...mine.filter((problem) => problem.blocksCall), ...mine.filter((problem) => !problem.blocksCall)];
}

/** Problems that belong to the agent (no wire): shown at the top of What it gets. */
export function agentPinProblems(pins: PinsReport | null): PinProblem[] {
  return (pins?.problems ?? []).filter((problem) => problem.wireId === null);
}

/** The wire problems the canvas shows in red: all but those that are pin problems (shown with the pin, quiet or red by their own weight). */
export function isPinProblemCode(code: string): boolean {
  return code === "pin-caches-nothing";
}

/**
 * The conversation pin menu: what its button says and what it offers, from the agent's settings (a pin is stored
 * only once the user set it; missing means the default 5 m). Picking the default's own value makes it the agent's own.
 */
export function conversationPinView(stored: ConversationPin | undefined): {
  button: string; fromDefault: boolean; items: { value: ConversationPin; label: string; hint?: string; on: boolean }[];
} {
  const fromDefault = stored === undefined;
  const pin = stored ?? "5m";
  const word = (value: ConversationPin) => (value === "off" ? "Off" : pinTime(value));
  return {
    button: fromDefault ? `${word(pin)} (default)` : word(pin),
    fromDefault,
    items: (["off", "5m", "1h"] as const).map((value) => ({
      value, label: word(value), on: value === pin, ...(fromDefault && value === pin ? { hint: "the default" } : {}),
    })),
  };
}

/**
 * The quiet note under the conversation pin menu: off, or not sent because the provider takes no pins. A provider
 * that is not set up is said once, under the provider menu, not here again.
 */
export function conversationPinNote(pins: PinsReport | null, stored: ConversationPin | undefined): string | null {
  if (stored === "off") return "the conversation is not cached";
  return pins?.takesPins === false ? notSentWords(pins) : null;
}
