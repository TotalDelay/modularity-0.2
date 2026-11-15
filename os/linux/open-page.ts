// Linux door for "open the page": hands the address to the desktop's default browser (xdg-open),
// with the desktop's settings rebuilt (see desktop-env.ts).
import { spawn } from "node:child_process";
import { desktopEnv } from "./desktop-env.ts";

// Resolves once the browser was asked to open the address; rejects with a plain message when
// that failed (no xdg-open, or it reported an error). A launcher still running after a few
// seconds counts as success: some keep running until the browser closes.
export async function openPage(url: string): Promise<void> {
  const desktop = await desktopEnv();
  const known = desktop.problems.length ? ` (${desktop.problems.join("; ")})` : "";
  return new Promise((resolve, reject) => {
    const child = spawn("xdg-open", [url], { detached: true, stdio: ["ignore", "ignore", "pipe"], env: desktop.env });
    let errorText = "";
    child.stderr?.on("data", (chunk: Buffer) => { errorText += chunk.toString(); });
    const timer = setTimeout(() => { child.stderr?.destroy(); child.unref(); resolve(); }, 3000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not open the page with xdg-open: ${error.message}${known}`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`xdg-open could not open the page (exit code ${code}): ${errorText.trim()}${known}`));
    });
  });
}
