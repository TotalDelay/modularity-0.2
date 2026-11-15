import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { AlreadyRunningError, claimDataFolder, RECORD_FILE } from "./instance.ts";
import { processIdentity } from "../os/process.ts";

function tempData(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instance-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const readRecord = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, RECORD_FILE), "utf8"));

test("claiming writes a record naming this process; release removes it", (t) => {
  const dir = tempData(t);
  const claim = claimDataFolder(path.join(dir, "new-folder"), { log: () => {} });
  const record = readRecord(path.join(dir, "new-folder"));
  assert.equal(record.format, 1);
  assert.equal(record.pid, process.pid);
  assert.equal(record.process, processIdentity(process.pid));
  assert.equal(record.port, null);
  claim.setPort(4999);
  assert.equal(readRecord(path.join(dir, "new-folder")).port, 4999);
  claim.release();
  assert.equal(fs.existsSync(path.join(dir, "new-folder", RECORD_FILE)), false);
  assert.deepEqual(fs.readdirSync(path.join(dir, "new-folder")), [], "no side files are left");
});

test("a second claim on the same folder is refused while the first is running", (t) => {
  const dir = tempData(t);
  const first = claimDataFolder(dir, { log: () => {} });
  t.after(() => first.release());
  assert.throws(() => claimDataFolder(dir, { log: () => {} }), (error) => {
    assert.ok(error instanceof AlreadyRunningError);
    assert.match(error.message, new RegExp(`already running on the data folder .* \\(process ${process.pid}\\)`));
    return true;
  });
  assert.equal(readRecord(dir).process, first.record.process, "the running app's record is untouched");
});

test("a record whose process is gone does not block the start", async (t) => {
  const dir = tempData(t);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
  const pid = child.pid!;
  const identity = processIdentity(pid)!;
  const exited = new Promise((resolve) => child.on("exit", resolve));
  child.kill();
  await exited;
  fs.writeFileSync(path.join(dir, RECORD_FILE), JSON.stringify({ format: 1, app: "modularity", pid, process: identity, port: 4300, startedAt: "x" }));
  const logged: string[] = [];
  const claim = claimDataFolder(dir, { log: (line) => logged.push(line) });
  t.after(() => claim.release());
  assert.equal(readRecord(dir).pid, process.pid);
  assert.match(logged.join("\n"), new RegExp(`process ${pid} is no longer this app`));
});

test("a record whose number now belongs to another program (after a reboot) does not block the start", (t) => {
  const dir = tempData(t);
  // The number is alive (it is this very test), but the identity is of a process from another boot.
  fs.writeFileSync(path.join(dir, RECORD_FILE), JSON.stringify({ format: 1, app: "modularity", pid: process.pid, process: "an-earlier-boot:1234", port: 4300, startedAt: "x" }));
  const claim = claimDataFolder(dir, { log: () => {} });
  t.after(() => claim.release());
  assert.equal(readRecord(dir).process, processIdentity(process.pid));
});

test("a broken record is replaced and said so", (t) => {
  const dir = tempData(t);
  fs.writeFileSync(path.join(dir, RECORD_FILE), "{half a rec");
  const logged: string[] = [];
  const claim = claimDataFolder(dir, { log: (line) => logged.push(line) });
  t.after(() => claim.release());
  assert.match(logged.join("\n"), /not valid JSON/);
});

test("release leaves a record that is not its own", (t) => {
  const dir = tempData(t);
  const logged: string[] = [];
  const claim = claimDataFolder(dir, { log: (line) => logged.push(line) });
  const other = { format: 1, app: "modularity", pid: 1, process: "someone-else", port: 1, startedAt: "x" };
  fs.writeFileSync(path.join(dir, RECORD_FILE), JSON.stringify(other));
  claim.release();
  assert.deepEqual(readRecord(dir), other);
  assert.match(logged.join("\n"), /names another process \(1\)/);
});
