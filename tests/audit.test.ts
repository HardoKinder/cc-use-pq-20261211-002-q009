import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { evidence, report, save, verify } from "../src/report/audit.js";
import { record } from "../src/intake/delimited.js";
import { compareAudits } from "../src/report/comparison.js";
import { contract, evidence as checks, fixture, sampling, witness } from "./fixtures.js";

test("signed merge of video and measurements preserves original span under bytewise replay", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("archive.json");
  const state = await save({ ...f.input, width: 1 }, 18, archive);
  assert.deepEqual(state.report.zones.map(zone => [zone.pipe, zone.state, zone.covered]), [
    ["PipeA", "complete", 100], ["PipeB", "complete", 60],
  ]);
  const piece = state.report.zones[0].pieces[0];
  assert.equal(piece.measurement!.item, "Metric");
  assert.deepEqual(piece.image!.witnesses, ["Glass", "Quartz"]);
  assert.equal((await verify(f.input, archive)).checksum, state.checksum);
  const original = await evidence(archive, f.input.sources, "First", "Metric");
  assert.deepEqual(Buffer.from(original.originalBase64, "base64"), f.first.measure);
  assert.equal(original.sample.span.start, f.first.begin.length);
});

test("partial observations split the exact spatial interval and retain unrelated coverage", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("observations.json", { observations: checks().map(row =>
    row.id === "QOne" ? { ...row, from: 20, to: 80 } : row) });
  const state = await report(f.input, 18);
  assert.deepEqual(state.zones[0].pieces.map(row => [row.from, row.to, row.state]), [
    [0, 20, "insufficient_witnesses"], [20, 80, "covered"], [80, 100, "insufficient_witnesses"],
  ]);
  assert.equal(state.zones[0].covered, 60);
  assert.equal(state.zones[1].covered, 60);
});

test("readings from the same inspection team cannot count twice", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("observations.json", { observations: checks().map(row =>
    row.observer === "Quartz" ? { ...row, observer: "Mirror" } : row) });
  const state = await report(f.input, 18);
  assert.equal(state.zones[0].covered, 0);
  assert.equal(state.zones[0].pieces[0].state, "insufficient_witnesses");
  assert.equal(state.zones[1].state, "complete");
});

test("a later conflicting receipt applies only when visible in the requested cutoff", async t => {
  const f = await fixture();
  t.after(f.close);
  const rows = checks();
  await f.json("observations.json", { observations: [...rows, { ...rows[0], state: "obscured", delivered: 21 }] });
  const initial = f.path("initial.json");
  const current = f.path("current.json");
  const one = await save(f.input, 18, initial);
  const two = await save(f.input, 21, current);
  assert.equal(one.report.zones[0].state, "complete");
  assert.equal(two.report.zones[0].pieces[0].state, "contradictory_evidence");
  assert.deepEqual(two.report.witnesses.conflicts, ["First/Metric"]);
  assert.equal(two.report.zones[1].state, "complete");
  const result = await compareAudits(initial, current);
  assert.deepEqual(result.findings[0].differences, [
    { from: 0, to: 100, fromState: "covered", toState: "contradictory_evidence", evidenceChanged: true },
  ]);
  assert.deepEqual(result.findings[1].differences, []);
  assert.equal((await verify(f.input, initial)).verified, true);
});

test("unauthorized blind observation and out-of-sample interval cannot furnish a witness", async t => {
  const f = await fixture();
  t.after(f.close);
  const rows = checks().filter(row => row.id !== "QOne");
  rows.push(witness("WrongPipe", "First", "Metric", "Stone", 0, 100));
  rows.push(witness("WrongBounds", "First", "Metric", "Quartz", 0, 101));
  await f.json("observations.json", { observations: rows });
  const result = await report(f.input, 18);
  assert.equal(result.zones[0].pieces[0].state, "insufficient_witnesses");
  assert.deepEqual(result.witnesses.ignored, [
    { id: "Quartz/WrongBounds", reason: "outside_sample" },
    { id: "Stone/WrongPipe", reason: "observer_scope" },
  ]);
});

test("partial legs never become signed coverage but valid other legs remain usable", async t => {
  const f = await fixture();
  t.after(f.close);
  const partial = sampling({ leg: "First", device: "Scout", pipe: "PipeA", from: 0, to: 100, disposition: "partial" });
  await writeFile(f.path("a.log"), partial.source);
  const result = await report(f.input, 18);
  assert.equal(result.sessions[0].status, "partial");
  assert.equal(result.zones[0].pieces[0].state, "no_measurement");
  assert.equal(result.zones[1].covered, 60);
});

test("same semantic event transferred twice does not compete with a conflicting event", async t => {
  const f = await fixture();
  t.after(f.close);
  const duplicate = record(["S", "First", "2", "10", "12", "measurement", "Metric",
    "0", "100", "usable", '流量提示;"弯道"\n𠀀号']);
  const source = Buffer.concat([f.first.begin, duplicate, f.first.measure, f.first.image, f.first.end]);
  await writeFile(f.path("a.log"), source);
  let result = await report(f.input, 18);
  assert.deepEqual(result.rejected.map(row => row.reason), ["duplicate"]);
  assert.equal(result.zones[0].state, "complete");
  const conflict = record(["S", "First", "2", "10", "12", "measurement", "Metric", "5", "100", "usable", "alternative"]);
  await writeFile(f.path("a.log"), Buffer.concat([source, conflict]));
  result = await report(f.input, 18);
  assert.equal(result.sessions[0].status, "disputed");
  assert.equal(result.zones[0].covered, 0);
  assert.equal(result.zones[1].state, "complete");
});

test("scope changes after issue cannot validate an archived result", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("archived.json");
  await save(f.input, 18, archive);
  const adapted = contract();
  adapted.pipes[0].zones[0].to = 80;
  await f.json("scope.json", adapted);
  await assert.rejects(() => verify(f.input, archive), /differs/);
  await f.json("scope.json", contract());
  await appendFile(f.path("a.log"), "\n");
  await assert.rejects(() => verify(f.input, archive), /differs/);
  await assert.rejects(() => evidence(archive, f.input.sources, "First", "Metric"), /no longer matches/);
});
