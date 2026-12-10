import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { save, report } from "../src/report/audit.js";
import { issueDossier, verifyDossier } from "../src/report/dossier.js";
import { contract, fixture, sampling, witness } from "./fixtures.js";

test("expired calibration and out-of-track fields are separate rejection reasons", async t => {
  const f = await fixture();
  t.after(f.close);
  const shortened = contract();
  shortened.devices[0].to = 10;
  await f.json("scope.json", shortened);
  let audit = await report(f.input, 18);
  assert.equal(audit.sessions[0].status, "complete");
  assert.deepEqual(audit.rejected.map(row => [row.sequence, row.reason]), [
    [2, "device_expired"], [3, "device_expired"],
  ]);
  await f.json("scope.json", contract());
  const invalid = sampling({ leg: "First", device: "Scout", pipe: "PipeA", from: 0, to: 121 });
  await writeFile(f.path("a.log"), invalid.source);
  audit = await report(f.input, 18);
  assert.deepEqual(audit.rejected.map(row => row.reason), ["outside_track", "outside_track"]);
  assert.equal(audit.zones[0].covered, 0);
  assert.equal(audit.zones[1].state, "complete");
});

test("the CLI offers different failure diagnostics for input contract and unsupported options", async t => {
  const f = await fixture();
  t.after(f.close);
  const flags = ["--scope", f.input.scope, "--sources", f.input.sources, "--observations", f.input.observations];
  const run = (...args: string[]) => spawnSync(process.execPath, ["dist/src/cli.js", ...args], { encoding: "utf8" });
  const format = run("preview", ...flags, "--at", "18", "--width", "x");
  assert.equal(format.status, 1);
  assert.match(format.stderr, /numeric field read width/);
  const check = run("issue", ...flags, "--at", "18", "--out", f.path("signed.json"), "--odd", "unused");
  assert.equal(check.status, 1);
  assert.match(check.stderr, /unexpected flag/);
  const issue = run("issue", ...flags, "--at", "18", "--out", f.path("signed.json"), "--width", "3");
  assert.equal(issue.status, 0);
  const verify = run("verify", ...flags, "--archive", f.path("signed.json"));
  assert.equal(verify.status, 0);
  assert.equal(JSON.parse(issue.stdout).checksum, JSON.parse(verify.stdout).checksum);
});

test("dossier verification checks the exact selected range of the recorded source", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("archived.json");
  const baseline = await save(f.input, 18, archive);
  const selection = { format: "survey-dossier-selection/1", purpose: "Record",
    archive: baseline.checksum, cutoff: 19, pieces: [{ pipe: "PipeA", zone: "Arch", from: 4, to: 20 }] };
  await f.json("selection.json", selection);
  const path = f.path("selection.json");
  const report = f.path("dossier.json");
  const output = await issueDossier(archive, path, report);
  assert.equal((await verifyDossier(archive, path, report)).checksum, output.checksum);
  selection.pieces[0].from = 5;
  await f.json("selection.json", selection);
  await assert.rejects(() => verifyDossier(archive, path, report), /different audit or selection/);
});

test("only sound observation can fill an interval whose prior receipt was outside its range", async t => {
  const f = await fixture();
  t.after(f.close);
  const entries = [
    witness("A", "First", "Metric", "Glass", 0, 100),
    witness("B", "First", "Metric", "Quartz", 0, 100),
    witness("C", "First", "Image", "Glass", 0, 100),
    witness("D", "First", "Image", "Quartz", 0, 120),
    { ...witness("E", "First", "Image", "Quartz", 45, 70), delivered: 20 },
  ];
  await f.json("observations.json", { observations: entries });
  const before = await report(f.input, 18);
  const after = await report(f.input, 20);
  assert.equal(before.zones[0].covered, 0);
  assert.deepEqual(after.zones[0].pieces.map(row => [row.from, row.to, row.state]), [
    [0, 45, "insufficient_witnesses"], [45, 70, "covered"], [70, 100, "insufficient_witnesses"],
  ]);
  assert.deepEqual(after.witnesses.ignored, [{ id: "Quartz/D", reason: "outside_sample" }]);
});
