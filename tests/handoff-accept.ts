import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { record } from "../src/intake/delimited.js";
import { save } from "../src/report/audit.js";
import { handoff, handoffEvidence, internalReview, issueHandoff, verifyHandoff } from "../src/report/handoff.js";
import { evidence, fixture, witness } from "./fixtures.js";

// End-to-end walkthrough of the partner handoff scenario from the task brief:
// the whole joint inspection is cross-validated by image + measurement, the
// coordinator grants only one small window, a supplementary grant is still
// transferring, and the anomaly island stays internal for the reviewer.
const f = await fixture();
try {
  const anomalyNote = '流量提示;"弯道" 异常@65';
  const metric = record(["S", "First", "2", "10", "12", "measurement", "Metric",
    "0", "100", "usable", anomalyNote]);
  const image = f.first.image;
  const alternate = record(["S", "First", "4", "12", "13", "measurement", "MetricAlt",
    "60", "80", "usable", "another measurement on the same leg"]);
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
  const material = await handoff(archive, grantPath);
  assert.equal((await verifyHandoff(archive, grantPath, handoffPath)).verified, true);

  const publicMetric = await handoffEvidence(archive, grantPath, handoffPath,
    f.input.sources, { leg: "First", item: "Metric", from: 32, to: 38 });
  assert.equal(Buffer.from(publicMetric.originalBase64, "base64").equals(metric), true);

  const deniedSwap = await handoffEvidence(archive, grantPath, handoffPath,
    f.input.sources, { leg: "First", item: "MetricAlt", from: 32, to: 38 })
    .then(() => { throw new Error("swap should be denied"); })
    .catch(error => String(error.message));
  const deniedJump = await handoffEvidence(archive, grantPath, handoffPath,
    f.input.sources, { leg: "First", item: "Image", from: 60, to: 80 })
    .then(() => { throw new Error("jump should be denied"); })
    .catch(error => String(error.message));

  const review = await internalReview(archive, grantPath, f.input.sources);
  const anomaly = review.regions.find(row => row.pipe === "PipeA" && row.from === 60 && row.to === 80)!;
  const anomalyBytes = Buffer.from(anomaly.measurementOriginalBase64, "base64");
  assert.ok(anomalyBytes.includes(Buffer.from("异常@65")));

  console.log(JSON.stringify({
    audit: archived.checksum,
    handoffChecksum: issued.checksum,
    publicRegions: material.fulfilled.map(row => ({
      permission: row.permission, pipe: row.pipe, zone: row.zone,
      from: row.from, to: row.to, approved: row.approved.map(span => [span.from, span.to]),
    })),
    permissionStates: material.permissions.map(row => [row.id, row.state]),
    internalRegions: material.internal.map(row => [row.pipe, row.zone, row.from, row.to]),
    publicReadback: { permission: publicMetric.permission, bytes: Buffer.from(publicMetric.originalBase64, "base64").length },
    swappedMeasurementDiagnostic: deniedSwap,
    unauthorizedJumpDiagnostic: deniedJump,
    internalAnomaly: { region: [anomaly.pipe, anomaly.from, anomaly.to], noteVisible: anomalyBytes.includes(Buffer.from("异常@65")) },
  }, null, 2));
} finally {
  await f.close();
}
