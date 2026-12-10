import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { record } from "../src/intake/delimited.js";
import { digest, save, saved } from "../src/report/audit.js";
import {
  authorizePublicRead,
  handoff,
  handoffEvidence,
  internalReview,
  issueHandoff,
  readHandoffPackage,
  verifyHandoff,
} from "../src/report/handoff.js";
import { evidence, fixture, witness } from "./fixtures.js";

type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * Narrative scenario: the observation group holds the whole joint inspection
 * (image + measurement across PipeA 0..100 and PipeB 10..70). The coordinator
 * grants the partner only WindowA [30,40], which sits inside a cross-material
 * covered island [20,45]. A supplementary permission for the anomaly island
 * [60,80] never finished transferring, so that island (and every other
 * covered span outside the grant) stays internal.
 */
async function narrative(t: { after: (fn: () => void) => void }) {
  const f: Fixture = await fixture();
  t.after(f.close);

  const anomalyNote = '流量提示;"弯道" 异常@65';
  const metric = record(["S", "First", "2", "10", "12", "measurement", "Metric",
    "0", "100", "usable", anomalyNote]);
  const image = f.first.image;
  const alternate = record(["S", "First", "4", "12", "13", "measurement", "MetricAlt",
    "60", "80", "usable", "alternate measurement"]);
  const end = record(["E", "First", "5", "14", "15", "complete"]);
  await writeFile(f.path("a.log"),
    Buffer.concat([f.first.begin, metric, image, alternate, end]));

  const rows = evidence().filter(row => !(row.observer === "Quartz" && row.item === "Image"));
  rows.push(witness("QImgA", "First", "Image", "Quartz", 20, 45));
  rows.push(witness("QImgB", "First", "Image", "Quartz", 60, 80));
  await f.json("observations.json", { observations: rows });

  const archive = f.path("audit.json");
  const archived = await save(f.input, 18, archive);

  const grantPath = f.path("grant.json");
  await f.json("grant.json", {
    format: "survey-grant/1",
    audit: archived.checksum,
    partner: "PartnerBlue",
    coordinator: "Coord",
    cutoff: 18,
    permissions: [
      { id: "WindowA", pipe: "PipeA", zone: "Arch", from: 30, to: 40,
        transfer: "complete", delivered: 16 },
      { id: "Supplement", pipe: "PipeA", zone: "Arch", from: 62, to: 78,
        transfer: "incomplete" },
    ],
  });

  const handoffPath = f.path("handoff.json");
  const issued = await issueHandoff(archive, grantPath, handoffPath);
  return { f, archive, grantPath, handoffPath, issued, metric, image, checksum: archived.checksum };
}

test("partner gets only the evidenced intersection of the grant; cross-material residuals stay internal", async t => {
  const s = await narrative(t);
  const material = await handoff(s.archive, s.grantPath);

  assert.equal(material.format, "survey-handoff/1");
  assert.equal(material.audit, s.checksum);
  assert.equal(material.partner, "PartnerBlue");
  assert.equal(material.at, 18);
  assert.equal(material.grantDigest, digest(JSON.parse(await readFile(s.grantPath, "utf8"))));

  assert.deepEqual(material.permissions.map(row => [row.id, row.state]), [
    ["WindowA", "active"],
    ["Supplement", "incomplete_transfer"],
  ]);
  assert.deepEqual(material.pending.map(row => row.id), ["Supplement"]);

  assert.deepEqual(material.fulfilled.map(row => [row.permission, row.from, row.to]), [
    ["WindowA", 30, 40],
  ]);
  assert.deepEqual(material.fulfilled[0].approved.map(span => [span.from, span.to]), [[30, 40]]);
  const approved = material.fulfilled[0].approved[0];
  assert.equal(approved.measurement.leg, "First");
  assert.equal(approved.measurement.item, "Metric");
  assert.deepEqual(approved.measurement.witnesses, ["Glass", "Quartz"]);
  assert.equal(approved.image.item, "Image");
  assert.deepEqual(approved.image.witnesses, ["Glass", "Quartz"]);
  assert.deepEqual(material.gaps, []);

  assert.deepEqual(material.internal.map(row => [row.pipe, row.zone, row.from, row.to]), [
    ["PipeA", "Arch", 20, 30],
    ["PipeA", "Arch", 40, 45],
    ["PipeA", "Arch", 60, 80],
    ["PipeB", "Drain", 10, 70],
  ]);
  const anomaly = material.internal.find(row => row.pipe === "PipeA" && row.from === 60 && row.to === 80)!;
  assert.equal(anomaly.reason, "cross_material_unlicensed");
  assert.equal(anomaly.measurement.item, "Metric");
  assert.equal(anomaly.image.item, "Image");
  assert.deepEqual(material.stamps.map(stamp => stamp.channel), ["RecorderA"]);

  assert.equal(s.issued.checksum, digest(material));
  assert.equal((await verifyHandoff(s.archive, s.grantPath, s.handoffPath)).verified, true);
});

test("public readback returns attested bytes inside the license and distinguishes swap from scope escape", async t => {
  const s = await narrative(t);

  const metricRead = await handoffEvidence(s.archive, s.grantPath, s.handoffPath,
    s.f.input.sources, { leg: "First", item: "Metric", from: 32, to: 38 });
  assert.equal(metricRead.decision, "authorized");
  assert.equal(metricRead.permission, "WindowA");
  assert.equal(Buffer.from(metricRead.originalBase64, "base64").equals(s.metric), true);

  const imageRead = await handoffEvidence(s.archive, s.grantPath, s.handoffPath,
    s.f.input.sources, { leg: "First", item: "Image", from: 30, to: 40 });
  assert.equal(Buffer.from(imageRead.originalBase64, "base64").equals(s.image), true);

  // The partner-side route needs only the issued package and the inventory,
  // not the internal archive or grant file.
  const packageMetric = await readHandoffPackage(s.handoffPath, s.f.input.sources,
    { leg: "First", item: "Metric", from: 30, to: 40 });
  assert.equal(packageMetric.channel, "measurement");
  assert.equal(Buffer.from(packageMetric.originalBase64, "base64").equals(s.metric), true);
  await assert.rejects(
    () => readHandoffPackage(s.handoffPath, s.f.input.sources,
      { leg: "First", item: "MetricAlt", from: 32, to: 38 }),
    /replaced_sample/);
  await assert.rejects(
    () => readHandoffPackage(s.handoffPath, s.f.input.sources,
      { leg: "First", item: "Image", from: 60, to: 80 }),
    /unauthorized_original/);

  // Positional envelope-less style mirrors evidence(archive, sources, leg, item).
  const positional = await handoffEvidence(s.archive, s.grantPath, s.f.input.sources,
    "First", "Metric", 32, 38);
  assert.equal(Buffer.from(positional.originalBase64, "base64").equals(s.metric), true);
  await assert.rejects(
    () => handoffEvidence(s.archive, s.grantPath, s.f.input.sources,
      "First", "MetricAlt", 32, 38),
    /replaced_sample/);
  await assert.rejects(
    () => handoffEvidence(s.archive, s.grantPath, s.f.input.sources,
      "First", "Image", 60, 80),
    /unauthorized_original/);

  // The same entry also accepts the partner-only package positional shape.
  const packagePositional = await handoffEvidence(s.handoffPath, s.f.input.sources,
    "First", "Metric", 30, 40);
  assert.equal(packagePositional.decision, "authorized");

  // Swapping the physical measurement file behind the same channel is caught
  // by the archived byte hash and is yet another distinguishable signal.
  await writeFile(s.f.path("a.log"), s.metric);
  await assert.rejects(
    () => readHandoffPackage(s.handoffPath, s.f.input.sources,
      { leg: "First", item: "Metric", from: 30, to: 40 }),
    /no longer matches the archived bytes/);

  // Presenting a different measurement that exists in the archive is a
  // replaced-sample denial, not a scope escape.
  await assert.rejects(
    () => handoffEvidence(s.archive, s.grantPath, s.handoffPath, s.f.input.sources,
      { leg: "First", item: "MetricAlt", from: 32, to: 38 }),
    /replaced_sample: .*another measurement/);

  // Jumping from the public window to the internal anomaly image/window is
  // an unauthorized-original denial with its own code.
  await assert.rejects(
    () => handoffEvidence(s.archive, s.grantPath, s.handoffPath, s.f.input.sources,
      { leg: "First", item: "Image", from: 60, to: 80 }),
    /unauthorized_original: .*unauthorized original/);

  // Even the attested record cannot be read beyond the licensed mileage range.
  await assert.rejects(
    () => handoffEvidence(s.archive, s.grantPath, s.handoffPath, s.f.input.sources,
      { leg: "First", item: "Metric", from: 0, to: 100 }),
    /unauthorized_original/);

  // The pure decision API reports the same two classes without IO.
  const material = await handoff(s.archive, s.grantPath);
  const archive = await saved(s.archive);
  const swap = authorizePublicRead(material, archive.report,
    { leg: "First", item: "MetricAlt", from: 32, to: 38 });
  assert.equal(swap.allowed, false);
  if (!swap.allowed) {
    assert.equal(swap.code, "replaced_sample");
  }
  const jump = authorizePublicRead(material, archive.report,
    { leg: "First", item: "Image", from: 60, to: 80 });
  assert.equal(jump.allowed, false);
  if (!jump.allowed) {
    assert.equal(jump.code, "unauthorized_original");
  }
});

test("internal review packet supplies original measurement and independent image for withheld regions", async t => {
  const s = await narrative(t);
  const review = await internalReview(s.archive, s.grantPath, s.f.input.sources);
  assert.equal(review.format, "survey-internal-review/1");
  assert.deepEqual(review.regions.map(row => [row.pipe, row.from, row.to]), [
    ["PipeA", 20, 30], ["PipeA", 40, 45], ["PipeA", 60, 80], ["PipeB", 10, 70],
  ]);
  const anomaly = review.regions.find(row => row.pipe === "PipeA" && row.from === 60 && row.to === 80)!;
  assert.ok(Buffer.from(anomaly.measurementOriginalBase64, "base64").includes(Buffer.from("异常@65")));
  assert.equal(Buffer.from(anomaly.imageOriginalBase64, "base64").equals(s.image), true);
  const drain = review.regions.find(row => row.pipe === "PipeB")!;
  assert.ok(drain.measurementOriginalBase64.length > 0);
  assert.ok(drain.imageOriginalBase64.length > 0);
});

test("grant contract errors, zone handling, overlapping grants and tamper detection", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("audit.json");
  const archived = await save(f.input, 18, archive);

  await f.json("wrong-audit.json", {
    format: "survey-grant/1", audit: "0".repeat(64), partner: "P", cutoff: 18,
    permissions: [{ id: "G", pipe: "PipeA", zone: "Arch", from: 0, to: 10 }],
  });
  await assert.rejects(() => handoff(archive, f.path("wrong-audit.json")), /another audit/);

  await f.json("early.json", {
    format: "survey-grant/1", audit: archived.checksum, partner: "P", cutoff: 17,
    permissions: [{ id: "G", pipe: "PipeA", zone: "Arch", from: 0, to: 10 }],
  });
  await assert.rejects(() => handoff(archive, f.path("early.json")), /predates/);

  await f.json("unknown-zone.json", {
    format: "survey-grant/1", audit: archived.checksum, partner: "P", cutoff: 18,
    permissions: [{ id: "Ghost", pipe: "PipeA", zone: "Missing", from: 0, to: 10 }],
  });
  const unknown = await handoff(archive, f.path("unknown-zone.json"));
  assert.deepEqual(unknown.fulfilled, []);
  assert.equal(unknown.gaps[0].reason, "unknown_zone");
  assert.deepEqual(unknown.internal.map(row => [row.pipe, row.from, row.to]), [
    ["PipeA", 0, 100], ["PipeB", 10, 70],
  ]);

  // Two adjacent complete grants cover all of PipeA; only PipeB stays internal.
  await f.json("full-a.json", {
    format: "survey-grant/1", audit: archived.checksum, partner: "P", cutoff: 18,
    permissions: [
      { id: "Left", pipe: "PipeA", zone: "Arch", from: 0, to: 40 },
      { id: "Right", pipe: "PipeA", zone: "Arch", from: 40, to: 100 },
    ],
  });
  const full = await handoff(archive, f.path("full-a.json"));
  assert.deepEqual(full.fulfilled.map(row => [row.permission, row.from, row.to]), [
    ["Left", 0, 40], ["Right", 40, 100],
  ]);
  assert.deepEqual(full.internal.map(row => [row.pipe, row.from, row.to]), [["PipeB", 10, 70]]);

  const envelope = f.path("h.json");
  const issued = await issueHandoff(archive, f.path("full-a.json"), envelope);
  assert.equal((await verifyHandoff(archive, f.path("full-a.json"), envelope)).verified, true);

  await f.json("full-b.json", {
    format: "survey-grant/1", audit: archived.checksum, partner: "P", cutoff: 18,
    permissions: [
      { id: "Left", pipe: "PipeA", zone: "Arch", from: 0, to: 41 },
      { id: "Right", pipe: "PipeA", zone: "Arch", from: 40, to: 100 },
    ],
  });
  await assert.rejects(() => verifyHandoff(archive, f.path("full-b.json"), envelope),
    /cannot be reproduced/);

  const raw = JSON.parse(await readFile(envelope, "utf8"));
  raw.handoff.partner = "Intruder";
  await writeFile(envelope, JSON.stringify(raw));
  await assert.rejects(() => verifyHandoff(archive, f.path("full-a.json"), envelope),
    /checksum differ/);
  assert.equal(issued.checksum.length, 64);
});

test("handoff CLI issues, verifies and enforces the readback scope with distinct diagnostics", async t => {
  const s = await narrative(t);
  const run = (...args: string[]) => spawnSync(process.execPath, ["dist/src/cli.js", ...args],
    { encoding: "utf8" });
  const base = ["--archive", s.archive, "--grant", s.grantPath];

  const view = run("handoff", ...base);
  assert.equal(view.status, 0, view.stderr);
  assert.equal(JSON.parse(view.stdout).format, "survey-handoff/1");

  const issuedPath = s.f.path("cli-handoff.json");
  const issue = run("issue-handoff", ...base, "--out", issuedPath);
  assert.equal(issue.status, 0, issue.stderr);

  const verify = run("verify-handoff", ...base, "--handoff", issuedPath);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).verified, true);

  const good = run("handoff-evidence", ...base, "--handoff", issuedPath,
    "--sources", s.f.input.sources, "--leg", "First", "--item", "Metric",
    "--from", "32", "--to", "38");
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).decision, "authorized");

  const packageRead = run("handoff-read", "--handoff", issuedPath,
    "--sources", s.f.input.sources, "--leg", "First", "--item", "Metric",
    "--from", "30", "--to", "40");
  assert.equal(packageRead.status, 0, packageRead.stderr);
  assert.equal(JSON.parse(packageRead.stdout).decision, "authorized");

  const swap = run("handoff-evidence", ...base, "--handoff", issuedPath,
    "--sources", s.f.input.sources, "--leg", "First", "--item", "MetricAlt",
    "--from", "32", "--to", "38");
  assert.equal(swap.status, 1);
  assert.match(swap.stderr, /replaced_sample/);

  const jump = run("handoff-evidence", ...base, "--handoff", issuedPath,
    "--sources", s.f.input.sources, "--leg", "First", "--item", "Image",
    "--from", "60", "--to", "80");
  assert.equal(jump.status, 1);
  assert.match(jump.stderr, /unauthorized_original/);
  assert.doesNotMatch(swap.stderr, /unauthorized_original/);
});
