import { test } from "node:test";
import assert from "node:assert/strict";
import { agentFactsText, asksRoute, effortView, modelView, providerStateText, providerView, routeReports, routeTotals } from "./agent-choices.ts";
import type { ProviderStatus } from "../provider-setup/types.ts";
import type { ModelInfo } from "../../providers/types.ts";
import type { ModelList, Reading } from "../lib/provider-lists.ts";

const supports = { cachePins: true, images: true, thinking: true };
const sonnet: ModelInfo = { id: "claude-made-up-5", label: "Made-up Sonnet 5", efforts: ["low", "medium", "high"], supports };
const plain: ModelInfo = { id: "claude-plain", label: "claude-plain", efforts: [], supports };
const status = (id: string, label: string, state: ProviderStatus["state"], problem: string | null = null): ProviderStatus =>
  ({ id, label, signIn: state === "off" ? "off" : "official", state, problem, apiKey: null });
const providers: Reading<ProviderStatus[]> = { state: "ready", value: [
  status("claude", "Claude", "ready"), status("gemini", "Gemini", "off"), status("fake", "Fake (test only)", "problem", "No API key is set for Fake"),
] };
const listed = (models: ModelInfo[], problem: string | null = null): Reading<ModelList> => ({ state: "ready", value: { models, problem } });
const settings = (provider: string, model: string, effort: string) => ({ provider, model, effort });

test("provider state in plain words", () => {
  assert.equal(providerStateText(status("claude", "Claude", "ready")), "ready");
  assert.equal(providerStateText(status("claude", "Claude", "off")), "off");
  assert.equal(providerStateText(status("claude", "Claude", "problem", "No API key is set")), "No API key is set");
});

test("provider menu: every provider with its state, an off one marked and pointing to the set-up", () => {
  const ready = providerView("claude", providers);
  assert.equal(ready.button, "Claude");
  assert.deepEqual(ready.items!.map((item) => [item.label, item.hint, item.on]), [["Claude", "ready", true], ["Gemini", "off", false], ["Fake (test only)", "No API key is set for Fake", false]]);
  assert.equal(ready.note, null);
  const off = providerView("gemini", providers);
  assert.deepEqual([off.button, off.note, off.offerSetUp], ["Gemini", { text: "Gemini is off: choose how it signs in.", kind: "warn" }, true]);
  assert.deepEqual(providerView("fake", providers).note, { text: "No API key is set for Fake", kind: "warn" });
  assert.deepEqual(providerView("openai", providers).note, { text: "“openai” is not a provider of this app: pick one", kind: "warn" });
  assert.deepEqual([providerView("", providers).button, providerView("", providers).note], ["Choose", null]);
  assert.deepEqual(providerView("claude", { state: "loading" }).note, { text: "loading providers", kind: "quiet" });
  assert.equal(providerView("claude", { state: "failed", message: "The app does not answer.", status: 0 }).items, null);
});

test("model menu: labels with ids, loading, the server's words, a model no longer listed stays", () => {
  const view = modelView(settings("claude", "claude-made-up-5", "high"), listed([sonnet, plain]));
  assert.deepEqual([view.button, view.id, view.notes, view.model], ["Made-up Sonnet 5", "claude-made-up-5", [], sonnet]);
  assert.deepEqual(view.items!.map((item) => [item.label, item.hint, item.on]), [["Made-up Sonnet 5", "claude-made-up-5", true], ["claude-plain", "claude-plain", false]]);
  // A label that is just the id is not said twice.
  assert.equal(modelView(settings("claude", "claude-plain", ""), listed([plain])).id, null);

  const loading = modelView(settings("claude", "claude-made-up-5", "high"), { state: "loading" });
  assert.deepEqual([loading.button, loading.items, loading.notes], ["claude-made-up-5", null, [{ text: "loading models", kind: "quiet" }]]);

  const off = modelView(settings("gemini", "gemini-made-up", "low"), { state: "failed", message: "Gemini is off; choose a sign-in for it in the settings first", status: 409 });
  // The provider's own line says it is off; the model menu says it only quietly, without the server's words again.
  assert.deepEqual([off.button, off.notes], ["gemini-made-up", [{ text: "models show once the provider is set up", kind: "quiet" }]]);
  const broken = modelView(settings("claude", "claude-made-up-5", "low"), { state: "failed", message: "The model list of Claude could not be read: 401", status: 502 });
  assert.deepEqual(broken.notes, [{ text: "The model list of Claude could not be read: 401", kind: "problem" }]);

  const gone = modelView(settings("claude", "claude-old-3", "high"), listed([sonnet], "Claude could not be asked; this is the list saved on 2026-11-01"));
  assert.equal(gone.button, "claude-old-3", "the current value is never replaced");
  assert.deepEqual(gone.notes, [{ text: "not in the provider's list", kind: "warn" }, { text: "Claude could not be asked; this is the list saved on 2026-11-01", kind: "quiet" }]);
  assert.equal(gone.model, null);

  assert.deepEqual(modelView(settings("claude", "", ""), listed([sonnet])).notes, [{ text: "no model chosen: pick one", kind: "warn" }]);
  assert.equal(modelView(settings("", "", ""), null).button, "Choose a provider first");
});

test("effort: the model's efforts; one it does not offer is said, never changed", () => {
  const fine = effortView(settings("claude", sonnet.id, "high"), sonnet);
  assert.deepEqual([fine.button, fine.items!.map((item) => [item.label, item.on]), fine.note], ["high", [["low", false], ["medium", false], ["high", true]], null]);
  const notOffered = effortView(settings("claude", sonnet.id, "max"), sonnet);
  assert.deepEqual([notOffered.button, notOffered.note], ["max", { text: "“max” is not offered by Made-up Sonnet 5: pick one", kind: "warn" }]);
  assert.deepEqual(effortView(settings("claude", sonnet.id, ""), sonnet).note, { text: "no effort chosen: pick one", kind: "warn" });
  const none = effortView(settings("claude", plain.id, ""), plain);
  assert.deepEqual([none.button, none.items!.map((item) => [item.value, item.label]), none.note], ["None", [["", "None"]], { text: "this model takes no effort setting", kind: "quiet" }]);
  assert.deepEqual(effortView(settings("claude", plain.id, "high"), plain).note, { text: "“high” is not offered by claude-plain: pick one", kind: "warn" });
  assert.deepEqual(effortView(settings("claude", "claude-old-3", "high"), null), { button: "high", items: null, note: null });
  assert.deepEqual(effortView(settings("claude", "claude-old-3", "high"), null, true).note, { text: "efforts show for a model from the list", kind: "quiet" });
});

test("route pieces: asked only for Claude, sized like pieces, their own totals line", () => {
  assert.equal(asksRoute(settings("claude", "claude-made-up-5", "high")), true);
  assert.equal(asksRoute(settings("claude", "", "")), false);
  assert.equal(asksRoute(settings("gemini", "gemini-made-up", "low")), false);
  // A stubbed answer of the route (the fake provider has no route).
  const pieces = [{ text: "x-made-up-header: a=1; b=2;", source: { id: "signin-personal", label: "Made-up login (required by this sign-in route)" } }];
  const reports = routeReports(pieces);
  assert.deepEqual(reports, [{ index: 0, path: "", lines: null, characters: 27, estimatedTokens: 7, cachePin: null }]);
  assert.deepEqual(routeTotals(reports, { pieces: 4, characters: 100, estimatedTokens: 26 }), {
    route: "Sign-in route · 1 piece · 27 chars · 7 tokens est.",
    all: "All together · 5 pieces · 127 chars · 33 tokens est.",
  });
  assert.equal(routeTotals([], { pieces: 4, characters: 100, estimatedTokens: 26 }), null);
  assert.equal(routeReports([{ text: "é😀", source: { id: "s", label: "S" } }])[0]!.characters, 2, "code points, as the assembly counts");
});

test("agent line: labels from the lists where they have one", () => {
  assert.equal(agentFactsText(settings("claude", sonnet.id, "high"), providers, listed([sonnet])), "Claude · Made-up Sonnet 5 · effort high");
  assert.equal(agentFactsText(settings("claude", "claude-old-3", "high"), providers, listed([sonnet])), "Claude · claude-old-3 · effort high");
  assert.equal(agentFactsText(settings("claude", sonnet.id, ""), { state: "loading" }, { state: "loading" }), "claude · claude-made-up-5 · effort none");
  assert.equal(agentFactsText(settings("", "", ""), providers, null), "no provider · no model · effort none");
});
