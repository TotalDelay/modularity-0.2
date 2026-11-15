/// <reference lib="dom" />
// The page shell: the frame views will sit in (bar lines on top, the main area below) and the
// live connection. No views yet.
import { startLive } from "./live.ts";
import { mountConnectionSign } from "./connection-sign.ts";

function mountFrame(root: HTMLElement): { bars: HTMLElement; main: HTMLElement } {
  const bars = document.createElement("header");
  bars.className = "bars";
  const main = document.createElement("main");
  main.className = "main";
  root.replaceChildren(bars, main);
  return { bars, main };
}

const root = document.getElementById("app");
if (!root) throw new Error("The page has no #app element");
mountFrame(root);
mountConnectionSign(document.body);
startLive();
