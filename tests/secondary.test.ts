import assert from "node:assert/strict";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { dossier, issueDossier } from "../src/report/dossier.js";
import { save, report } from "../src/report/audit.js";
import { followup, issueFollowup, verifyFollowup } from "../src/report/followup.js";
import { saveSiteCheck, siteCheck, verifySiteCheck } from "../src/report/site-check.js";
import { summary } from "../src/report/summary.js";
import { evidence, fixture } from "./fixtures.js";

test("follow-up gives urgency priority and spends capacity only on uncovered space", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("observations.json", { observations: evidence().map(row =>
    row.id === "QOne" ? { ...row, from: 20, to: 50 } : row) });
  const path = f.path("snapshot.json");
  await save(f.input, 18, path);
  const plan = {
    format: "survey-followup-plan/1",
    requests: [
      { request: "Normal", pipe: "PipeA", zone: "Arch", from: 0, to: 100, crew: "Afternoon", priority: "normal" },
      { request: "Urgent", pipe: "PipeA", zone: "Arch", from: 10, to: 30, crew: "Afternoon", priority: "urgent" },
      { request: "Known", pipe: "PipeB", zone: "Drain", from: 10, to: 70, crew: "Other", priority: "normal" },
      { request: "Foreign", pipe: "PipeA", zone: "Arch", from: 50, to: 60, crew: "Other", priority: "normal" },
      { request: "Outside", pipe: "PipeA", zone: "Arch", from: 90, to: 104, crew: "Afternoon", priority: "normal" },
    ],
    crews: [{ id: "Afternoon", pipes: ["PipeA"], capacity: 75 }, { id: "Other", pipes: ["PipeB"], capacity: 60 }],
  };
  await f.json("plan.json", plan);
  const destination = f.path("followup.json");
  const issued = await issueFollowup(path, f.path("plan.json"), destination);
  assert.deepEqual(issued.plan.decisions.map(row => [row.request, row.state]), [
    ["Urgent", "planned"], ["Foreign", "no_crew"], ["Known", "complete"], ["Normal", "capacity"], ["Outside", "outside_zone"],
  ]);
  assert.deepEqual(issued.plan.decisions[0].gaps, [{ from: 10, to: 20 }]);
  assert.deepEqual(issued.plan.remaining, [{ crew: "Afternoon", distance: 65 }, { crew: "Other", distance: 60 }]);
  assert.equal((await verifyFollowup(path, f.path("plan.json"), destination)).verified, true);
  plan.crews[0].capacity = 95;
  await f.json("plan.json", plan);
  assert.equal((await followup(path, f.path("plan.json"))).decisions[3].state, "planned");
  await assert.rejects(() => verifyFollowup(path, f.path("plan.json"), destination), /does not reproduce/);
});

test("a selected interval is included only if completely covered and stamped", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("observations.json", { observations: evidence().map(row =>
    row.id === "QTwo" ? { ...row, from: 20, to: 50 } : row) });
  const audit = f.path("snapshot.json");
  const staged = await save(f.input, 18, audit);
  const selection = { format: "survey-dossier-selection/1", purpose: "Followup", archive: staged.checksum, cutoff: 21,
    pieces: [{ pipe: "PipeA", zone: "Arch", from: 20, to: 50 }, { pipe: "PipeA", zone: "Arch", from: 50, to: 85 }] };
  await f.json("selection.json", selection);
  const loc = f.path("selection.json");
  const output = f.path("dossier.json");
  const { material } = await issueDossier(audit, loc, output);
  assert.deepEqual(material.fulfilled.map(item => [item.from, item.to]), [[20, 50]]);
  assert.deepEqual(material.gaps.map(item => item.reason), ["coverage_gap"]);
  assert.deepEqual(material.stamps.map(stamp => stamp.channel), ["RecorderA"]);
  selection.pieces[1].from = 49;
  await f.json("selection.json", selection);
  await assert.rejects(() => dossier(audit, loc), /repeats an interval/);
});

test("physical review distinguishes stale materials and registered scope", async t => {
  const f = await fixture();
  t.after(f.close);
  const file = f.path("base.json");
  const issued = await save(f.input, 18, file);
  const template = { check: "Same", inspector: "Onsite", pipe: "PipeA", zone: "Arch",
    from: 20, to: 40, image: "Image", metric: "Metric", observed: 19, received: 21, result: "agrees" };
  const draft = { format: "survey-site/1", audit: issued.checksum,
    inspectors: [{ label: "Onsite", jurisdiction: ["PipeA"] }, { label: "Other", jurisdiction: ["PipeB"] }],
    checks: [template, { ...template, check: "Stale", image: "OldImage" },
      { ...template, check: "WrongInspector", inspector: "Other" },
      { ...template, check: "Different", result: "different" },
      { ...template, check: "Before", observed: 17 }] };
  await f.json("onsite.json", draft);
  const packet = f.path("onsite.json");
  const destination = f.path("confirmed.json");
  const signed = await saveSiteCheck(file, packet, 22, destination);
  assert.deepEqual(signed.result.results.map(row => row.state), [
    "manual_difference", "verified", "replaced_sample", "outside_scope",
  ]);
  assert.deepEqual(signed.result.ignored, [{ check: "Before", reason: "before_signed_audit" }]);
  assert.equal((await verifySiteCheck(file, packet, destination)).verified, true);
  draft.checks.push({ ...template, result: "different" });
  await f.json("onsite.json", draft);
  assert.equal((await siteCheck(file, packet, 22)).results[1].state, "conflict");
  await assert.rejects(() => verifySiteCheck(file, packet, destination), /differ/);
});

test("coverage summary counts lengths by reason and limits a chosen pipe", async t => {
  const f = await fixture();
  t.after(f.close);
  const newEvidence = evidence().filter(row => row.id !== "STwo");
  await f.json("observations.json", { observations: newEvidence });
  const file = f.path("audit.json");
  await save(f.input, 18, file);
  const aggregate = await summary(file);
  assert.equal(aggregate.rows[0].byFinding.complete, 100);
  assert.deepEqual(aggregate.rows[0].witnesses, ["Glass", "Quartz"]);
  assert.equal(aggregate.rows[1].byFinding.insufficientWitnesses, 60);
  assert.deepEqual(aggregate.outstanding, [{ pipe: "PipeB", zone: "Drain", length: 60, covered: 0 }]);
  const filtered = await summary(file, "PipeA");
  assert.equal(filtered.rows.length, 1);
  assert.deepEqual(filtered.outstanding, []);
  await assert.rejects(() => summary(file, "Unlisted"), /does not appear/);
});

test("files are confined to the inventory and duplicate physical files cannot be listed", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("sources.json", { sources: [{ channel: "One", file: f.path("a.log") }] });
  await assert.rejects(() => report(f.input, 18), /relative/);
  await symlink("a.log", f.path("other.log"));
  await f.json("sources.json", { sources: [
    { channel: "One", file: "a.log" }, { channel: "Two", file: "other.log" },
  ] });
  await assert.rejects(() => report(f.input, 18), /same data file/);
  await f.json("sources.json", { sources: [{ channel: "One", file: "a.log" }] });
  const original = await readFile(f.path("a.log"));
  await writeFile(f.path("a.log"), original.subarray(0, original.length - 1));
  const result = await report(f.input, 18);
  assert.equal(result.intake[0].reason, "format:tail");
  assert.equal(result.sessions[0].status, "open");
});
