import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { desktopEnv } from "./desktop-env.ts";

// A stand-in runtime folder with a Wayland socket file and two desktop instances.
function runtimeDir(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-env-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "wayland-1"), "");
  for (const [name, age] of [["older", 100], ["newer", 1]] as const) {
    fs.mkdirSync(path.join(dir, "hypr", name), { recursive: true });
    fs.writeFileSync(path.join(dir, "hypr", name, ".socket.sock"), "");
    const time = new Date(Date.now() - age * 1000);
    fs.utimesSync(path.join(dir, "hypr", name), time, time);
  }
  return dir;
}

test("live settings are kept as they are", async (t) => {
  const run = runtimeDir(t);
  const { env, problems } = await desktopEnv({
    env: { XDG_RUNTIME_DIR: run, WAYLAND_DISPLAY: "wayland-1", HYPRLAND_INSTANCE_SIGNATURE: "older" },
    showEnvironment: () => Promise.reject(new Error("must not be asked")),
  });
  assert.equal(env.WAYLAND_DISPLAY, "wayland-1");
  assert.equal(env.HYPRLAND_INSTANCE_SIGNATURE, "older");
  assert.deepEqual(problems, []);
});

test("settings whose socket is gone are replaced from the service manager, then the newest live desktop", async (t) => {
  const run = runtimeDir(t);
  const { env } = await desktopEnv({
    env: { XDG_RUNTIME_DIR: run, WAYLAND_DISPLAY: "wayland-9", HYPRLAND_INSTANCE_SIGNATURE: "gone" },
    showEnvironment: async () => "WAYLAND_DISPLAY=wayland-1\nHYPRLAND_INSTANCE_SIGNATURE=also-gone\nXDG_SESSION_TYPE=wayland\n",
  });
  assert.equal(env.WAYLAND_DISPLAY, "wayland-1");
  assert.equal(env.HYPRLAND_INSTANCE_SIGNATURE, "newer");
  assert.equal(env.XDG_SESSION_TYPE, "wayland");
});

test("a failing service manager is reported, and nothing found is reported", async (t) => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-env-empty-"));
  t.after(() => fs.rmSync(run, { recursive: true, force: true }));
  const { env, problems } = await desktopEnv({ env: { XDG_RUNTIME_DIR: run }, showEnvironment: () => Promise.reject(new Error("no systemctl")) });
  assert.equal(env.WAYLAND_DISPLAY, undefined);
  assert.deepEqual(problems, ["could not read the desktop's settings from systemctl: no systemctl", "no desktop display was found"]);
});
