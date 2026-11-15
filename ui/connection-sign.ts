/// <reference lib="dom" />
// A small sign in the corner that shows whether the page is connected to the app's live events.
import { onLiveState } from "./live.ts";
import type { LiveState } from "./live.ts";

const WORDS: Record<LiveState, { text: string; title: string }> = {
  connecting: { text: "Connecting", title: "Connecting to the app" },
  live: { text: "Live", title: "Connected: changes show as they happen" },
  lost: { text: "Not connected", title: "The app does not answer; trying again" },
};

export function mountConnectionSign(parent: HTMLElement): void {
  const sign = document.createElement("div");
  sign.className = "live-sign";
  sign.setAttribute("role", "status");
  const square = document.createElement("span");
  square.className = "sq";
  const words = document.createElement("span");
  sign.append(square, words);
  parent.append(sign);
  onLiveState((state) => {
    sign.className = `live-sign ${state}`;
    sign.dataset.state = state;
    words.textContent = WORDS[state].text;
    sign.title = WORDS[state].title;
  });
}
