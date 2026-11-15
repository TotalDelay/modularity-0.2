// The desktop's settings for anything the app opens on the screen (a browser, a window).
// The app may have been started before the desktop exported its settings (a user service), or the
// desktop may have restarted since: settings whose socket is gone are dropped, gaps are filled from
// `systemctl --user show-environment`, and as a last resort the newest live desktop is used.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

const DESKTOP_VARS = ["WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE", "DISPLAY", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE"];

export type DesktopEnv = {
  env: Record<string, string>;
  // What could not be found out; shown when opening something fails.
  problems: string[];
};

export type DesktopEnvOptions = {
  env?: Record<string, string | undefined>;
  // Returns the output of `systemctl --user show-environment` (tests give a stand-in).
  showEnvironment?: () => Promise<string>;
};

function systemctlShowEnvironment(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("systemctl", ["--user", "show-environment"], { encoding: "utf8", timeout: 2000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

export async function desktopEnv(options: DesktopEnvOptions = {}): Promise<DesktopEnv> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? process.env)) if (value !== undefined) env[key] = value;
  const problems: string[] = [];
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;

  const live = (key: string): boolean => {
    const value = env[key];
    if (!value) return false;
    if (key === "HYPRLAND_INSTANCE_SIGNATURE") return fs.existsSync(path.join(runtime, "hypr", value));
    if (key === "WAYLAND_DISPLAY") return fs.existsSync(value.startsWith("/") ? value : path.join(runtime, value));
    return true;
  };
  for (const key of ["WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"]) if (env[key] && !live(key)) delete env[key];

  if (!(env.WAYLAND_DISPLAY && env.HYPRLAND_INSTANCE_SIGNATURE)) {
    try {
      const text = await (options.showEnvironment ?? systemctlShowEnvironment)();
      for (const line of text.split("\n")) {
        const cut = line.indexOf("=");
        if (cut < 0) continue;
        const key = line.slice(0, cut);
        const value = line.slice(cut + 1);
        if (!DESKTOP_VARS.includes(key) || env[key] || value.startsWith("$'")) continue;
        env[key] = value;
        if (!live(key)) delete env[key];
      }
    } catch (error) {
      problems.push(`could not read the desktop's settings from systemctl: ${(error as Error).message}`);
    }
  }

  if (!env.HYPRLAND_INSTANCE_SIGNATURE && fs.existsSync(path.join(runtime, "hypr"))) {
    const dirs = fs.readdirSync(path.join(runtime, "hypr"))
      .filter((dir) => fs.existsSync(path.join(runtime, "hypr", dir, ".socket.sock")))
      .map((dir) => ({ dir, time: fs.statSync(path.join(runtime, "hypr", dir)).mtimeMs }))
      .sort((a, b) => b.time - a.time);
    if (dirs[0]) env.HYPRLAND_INSTANCE_SIGNATURE = dirs[0].dir;
  }
  if (!env.WAYLAND_DISPLAY && !env.DISPLAY && fs.existsSync(runtime)) {
    const socket = fs.readdirSync(runtime).filter((name) => /^wayland-\d+$/.test(name)).sort()[0];
    if (socket) env.WAYLAND_DISPLAY = socket;
  }
  if (!env.WAYLAND_DISPLAY && !env.DISPLAY) problems.push("no desktop display was found");
  env.XDG_RUNTIME_DIR ??= runtime;
  return { env, problems };
}
