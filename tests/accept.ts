import assert from "node:assert/strict";
import { evidence, save, verify } from "../src/report/audit.js";
import { followup } from "../src/report/followup.js";
import { evidence as checks, fixture } from "./fixtures.js";

const fixtureData = await fixture();
try {
  const { input, path, json } = fixtureData;
  await json("observations.json", { observations: checks().map(row =>
    row.id === "QOne" ? { ...row, delivered: 21 } : row) });
  const before = await save({ ...input, width: 1 }, 18, path("initial.json"));
  const after = await save(input, 21, path("later.json"));
  assert.equal(before.report.zones[0].covered, 0);
  assert.equal(after.report.zones[0].covered, 100);
  assert.equal(before.report.zones[1].covered, 60);
  assert.equal((await verify(input, path("initial.json"))).verified, true);
  const exact = await evidence(path("later.json"), input.sources, "First", "Metric");
  assert.deepEqual(Buffer.from(exact.originalBase64, "base64"), fixtureData.first.measure);
  await json("plan.json", { format: "survey-followup-plan/1",
    crews: [{ id: "LaterCrew", pipes: ["PipeA"], capacity: 100 }],
    requests: [{ request: "Revisit", pipe: "PipeA", zone: "Arch", from: 0, to: 100, crew: "LaterCrew", priority: "normal" }] });
  assert.equal((await followup(path("initial.json"), path("plan.json"))).decisions[0].state, "planned");
  console.log(JSON.stringify({ coveredBeforeReceipt: 0, coveredAfterReceipt: 100, unrelated: 60, originalVerified: true }));
} finally {
  await fixtureData.close();
}
