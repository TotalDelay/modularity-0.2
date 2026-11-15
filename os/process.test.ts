import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { processIdentity } from "./process.ts";

test("the same process keeps its identity", () => {
  const a = processIdentity(process.pid);
  assert.ok(a);
  assert.equal(processIdentity(process.pid), a);
});

test("no process, no identity", () => {
  assert.equal(processIdentity(0), null);
  assert.equal(processIdentity(-5), null);
  assert.equal(processIdentity(2 ** 30), null);
});

test("two different processes have different identities, and a finished one has none", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
  const pid = child.pid;
  assert.ok(pid);
  const id = processIdentity(pid);
  assert.ok(id);
  assert.notEqual(id, processIdentity(process.pid));
  const exited = new Promise((resolve) => child.on("exit", resolve));
  child.kill();
  await exited;
  assert.equal(processIdentity(pid), null);
});
