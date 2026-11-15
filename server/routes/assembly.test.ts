// The assembly route through real HTTP on a temp data folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { call, startTestApp } from "../testing.ts";

test("assembly: the pieces and report of an agent, with problems and storage errors as statuses", async (t) => {
  const app = await startTestApp(t);
  const environment = (await call(app.url, "POST", "/environments", { name: "Work" })).body.environment;
  const modules = `/environments/${environment.id}/modules`;
  const agent = (await call(app.url, "POST", modules, {
    kind: "agent", label: "Writer", settings: { provider: "fake", model: "fake-small", effort: "low" },
  })).body.module;
  const notes = (await call(app.url, "POST", modules, { kind: "context", label: "Notes" })).body.module;
  await call(app.url, "PUT", `/modules/${notes.id}/file?path=plan.md`, { text: "one\ntwo\nthree\n" });
  await call(app.url, "PUT", `/modules/${notes.id}/file?path=rules.md`, { text: "Be brief.\n" });
  const wires = `/environments/${environment.id}/wires`;
  await call(app.url, "POST", wires, { from: notes.id, to: agent.id, delivers: { kind: "lines", file: "plan.md", from: 2, to: 5 } });
  await call(app.url, "POST", wires, { from: notes.id, to: agent.id, delivers: { kind: "files", files: ["rules.md"] } });

  const answer = await call(app.url, "GET", `/environments/${environment.id}/assembly/${agent.id}`);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.pieces, [
    { text: "two\nthree\n", source: { id: notes.id, label: "Notes" } },
    { text: "Be brief.\n", source: { id: notes.id, label: "Notes" } },
  ]);
  const report = answer.body.report;
  assert.deepEqual(report.agent, { id: agent.id, label: "Writer" });
  assert.equal(report.wires.length, 2);
  assert.deepEqual(report.wires[0].pieces[0].lines, { from: 2, to: 3 });
  assert.deepEqual(report.problems.map((p: { code: string }) => p.code), ["lines-beyond-end"]);
  assert.deepEqual(report.totals, { wires: 2, pieces: 2, characters: 20, estimatedTokens: 6, problems: 1, pins: 1, pinProblems: 1 });

  const missingEnvironment = await call(app.url, "GET", `/environments/env_000000000000/assembly/${agent.id}`);
  assert.equal(missingEnvironment.status, 404);
  assert.match(missingEnvironment.body.error, /no environment/);
  const missingAgent = await call(app.url, "GET", `/environments/${environment.id}/assembly/mod_000000000000`);
  assert.equal(missingAgent.status, 404);
  const other = (await call(app.url, "POST", "/environments", { name: "Other" })).body.environment;
  const elsewhere = await call(app.url, "GET", `/environments/${other.id}/assembly/${agent.id}`);
  assert.equal(elsewhere.status, 404);
  assert.match(elsewhere.body.error, /not in the environment "Other"/);
  const notAnAgent = await call(app.url, "GET", `/environments/${environment.id}/assembly/${notes.id}`);
  assert.equal(notAnAgent.status, 400);
  assert.match(notAnAgent.body.error, /is a context module/);
});
