/// <reference lib="dom" />
// The plain rules behind an agent's three menus (provider, model, effort), what the sign-in route adds
// to "What it gets", and the names the Chat view's agent line shows. No drawing here, so it is tested
// in node. Nothing is ever changed on its own: a model or effort the lists do not offer stays the
// agent's value and is said plainly, for the user to pick another.
import type { AgentSettings } from "../../core/storage/types.ts";
import type { PieceReport } from "../../core/assembly/types.ts";
import type { ModelInfo, Piece } from "../../providers/types.ts";
import type { ProviderStatus } from "../provider-setup/types.ts";
import type { ModelList, Reading } from "../lib/provider-lists.ts";
import { count, sizeText } from "./logic.ts";

/** A note under a menu: quiet (small grey), warn (needs the user, accent) or problem (red). */
export type Note = { text: string; kind: "quiet" | "warn" | "problem" };

export type Choice = { value: string; label: string; hint?: string; code?: boolean; on: boolean };

/** A provider's state in plain words: "ready", "off", or its problem sentence. */
export function providerStateText(status: ProviderStatus): string {
  if (status.state === "ready") return "ready";
  if (status.state === "off") return "off";
  return status.problem ?? "not ready";
}

export type ProviderView = { button: string; items: Choice[] | null; note: Note | null; offerSetUp: boolean };

export function providerView(current: string, reading: Reading<ProviderStatus[]>): ProviderView {
  if (reading.state === "loading") return { button: current || "Choose", items: null, note: { text: "loading providers", kind: "quiet" }, offerSetUp: false };
  if (reading.state === "failed") return { button: current || "Choose", items: null, note: { text: reading.message, kind: "problem" }, offerSetUp: false };
  const items = reading.value.map((status) => ({ value: status.id, label: status.label, hint: providerStateText(status), on: status.id === current }));
  if (current === "") return { button: "Choose", items, note: null, offerSetUp: false };
  const status = reading.value.find((item) => item.id === current);
  if (!status) return { button: current, items, note: { text: `“${current}” is not a provider of this app: pick one`, kind: "warn" }, offerSetUp: false };
  if (status.state === "ready") return { button: status.label, items, note: null, offerSetUp: false };
  if (status.state === "off") return { button: status.label, items, note: { text: `${status.label} is off: choose how it signs in.`, kind: "warn" }, offerSetUp: true };
  return { button: status.label, items, note: { text: status.problem ?? `${status.label} is not ready.`, kind: "warn" }, offerSetUp: true };
}

export type ModelView = {
  /** What the button says (the model's label when the list has it, else its id), and the id small beside it. */
  button: string;
  id: string | null;
  /** The menu's options; null when there is nothing to pick from (yet). */
  items: Choice[] | null;
  notes: Note[];
  /** The chosen model as the list describes it; null when the list does not have it. */
  model: ModelInfo | null;
  /** The list was read (so "not in the list" is known). */
  listed: boolean;
};

export function modelView(settings: AgentSettings, reading: Reading<ModelList> | null): ModelView {
  const current = settings.model;
  const shown = { button: current || "Choose", id: null };
  if (settings.provider === "" || reading === null) {
    return { ...shown, button: current || "Choose a provider first", items: null, notes: [], model: null, listed: false };
  }
  if (reading.state === "loading") return { ...shown, items: null, notes: [{ text: "loading models", kind: "quiet" }], model: null, listed: false };
  if (reading.state === "failed") {
    // 409: the provider is off or not set up, which its own line already says (once, there); anything else is a breakage.
    const note: Note = reading.status === 409
      ? { text: "models show once the provider is set up", kind: "quiet" }
      : { text: reading.message, kind: "problem" };
    return { ...shown, items: null, notes: [note], model: null, listed: false };
  }
  const { models, problem } = reading.value;
  const items = models.map((model) => ({ value: model.id, label: model.label, hint: model.id, code: true, on: model.id === current }));
  const notes: Note[] = [];
  const model = models.find((item) => item.id === current) ?? null;
  if (current !== "" && !model) notes.push({ text: "not in the provider's list", kind: "warn" });
  if (current === "") notes.push({ text: models.length === 0 ? "the provider offers no models" : "no model chosen: pick one", kind: "warn" });
  if (problem) notes.push({ text: problem, kind: "quiet" });
  return {
    button: model ? model.label : current || "Choose",
    id: model && model.label !== model.id ? model.id : null,
    items, notes, model, listed: true,
  };
}

export type EffortView = { button: string; items: Choice[] | null; note: Note | null };

const effortWord = (effort: string) => (effort === "" ? "None" : effort);

/** The chosen model's efforts; a model without any offers only "None". listed: the model list was read. */
export function effortView(settings: AgentSettings, model: ModelInfo | null, listed = false): EffortView {
  const current = settings.effort;
  if (!model) {
    // The list was read and does not have the model: say why there is nothing to pick.
    const note: Note | null = listed && settings.model !== "" ? { text: "efforts show for a model from the list", kind: "quiet" } : null;
    return { button: effortWord(current), items: null, note };
  }
  const offered = model.efforts.length === 0 ? [""] : model.efforts;
  const items = offered.map((effort) => ({ value: effort, label: effortWord(effort), on: effort === current }));
  let note: Note | null = null;
  if (!offered.includes(current)) {
    note = current === ""
      ? { text: "no effort chosen: pick one", kind: "warn" }
      : { text: `“${current}” is not offered by ${model.label}: pick one`, kind: "warn" };
  } else if (model.efforts.length === 0) {
    note = { text: "this model takes no effort setting", kind: "quiet" };
  }
  return { button: effortWord(current), items, note };
}

// ---- what the sign-in route puts before the pieces ----

/** A route's answer as the page keeps it per agent: the pieces, or the server's words why it cannot say. */
export type RouteAnswer = { signIn: string; pieces: Piece[] } | { error: string };

/** Whether "What it gets" asks the sign-in route of this agent's provider (only Claude has such a route). */
export function asksRoute(settings: AgentSettings): boolean {
  return settings.provider === "claude" && settings.model !== "";
}

const characters = (text: string) => [...text].length;

/** The route's pieces in the shape the piece look takes (no path, no lines). */
export function routeReports(pieces: Piece[]): PieceReport[] {
  return pieces.map((piece, index) => {
    const chars = characters(piece.text);
    return { index, path: "", lines: null, characters: chars, estimatedTokens: Math.ceil(chars / 4), cachePin: null };
  });
}

/** The totals lines: the route's own line, and the line of everything together, when the route adds pieces. */
export function routeTotals(reports: PieceReport[], totals: { pieces: number; characters: number; estimatedTokens: number }): { route: string; all: string } | null {
  if (reports.length === 0) return null;
  const chars = reports.reduce((sum, piece) => sum + piece.characters, 0);
  const tokens = reports.reduce((sum, piece) => sum + piece.estimatedTokens, 0);
  return {
    route: `Sign-in route · ${count(reports.length, "piece")} · ${sizeText(chars, tokens)}`,
    all: `All together · ${count(reports.length + totals.pieces, "piece")} · ${sizeText(chars + totals.characters, tokens + totals.estimatedTokens)}`,
  };
}

// ---- the Chat view's agent line ----

/** "Claude · Claude Sonnet 5 · effort high": labels from the lists where they have one, else the ids. */
export function agentFactsText(settings: AgentSettings, providers: Reading<ProviderStatus[]>, models: Reading<ModelList> | null): string {
  const provider = providers.state === "ready" ? providers.value.find((item) => item.id === settings.provider) : undefined;
  const model = models?.state === "ready" ? models.value.models.find((item) => item.id === settings.model) : undefined;
  return `${provider?.label ?? (settings.provider || "no provider")} · ${model?.label ?? (settings.model || "no model")} · effort ${settings.effort || "none"}`;
}
