import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { record } from "../src/intake/delimited.js";
import type { Inputs } from "../src/report/audit.js";

export interface Sample {
  leg: string;
  device: string;
  pipe: string;
  from: number;
  to: number;
  captured?: number;
  second?: string;
  disposition?: "complete" | "partial";
}

export function sampling(input: Sample) {
  const { leg, pipe, device, from, to, captured = 10, second = "image",
    disposition = "complete" } = input;
  const begin = record(["B", leg, "1", "7", "9", device, pipe]);
  const measure = record(["S", leg, "2", String(captured), "12", "measurement", "Metric",
    String(from), String(to), "usable", '流量提示;"弯道"\n𠀀号']);
  const image = record(["S", leg, "3", "11", "13", "image", "Image",
    String(from), String(to), second === "image" ? "usable" : "obscured", "图片 17"]);
  const end = record(["E", leg, "4", "14", "15", disposition]);
  return { source: Buffer.concat([begin, measure, image, end]), begin, measure, image, end };
}

export function contract() {
  return {
    format: "survey-scope/1",
    edition: "Spring",
    pipes: [
      { id: "PipeA", length: 120, zones: [{ zone: "Arch", from: 0, to: 100, witnesses: 2 }] },
      { id: "PipeB", length: 120, zones: [{ zone: "Drain", from: 10, to: 70, witnesses: 1 }] },
    ],
    devices: [
      { device: "Scout", pipes: ["PipeA"], from: 0, to: 25 },
      { device: "Survey", pipes: ["PipeB"], from: 0, to: 25 },
    ],
    observers: [
      { observer: "Glass", team: "Blue", pipes: ["PipeA"] },
      { observer: "Mirror", team: "Blue", pipes: ["PipeA"] },
      { observer: "Quartz", team: "Gold", pipes: ["PipeA"] },
      { observer: "Stone", team: "Grey", pipes: ["PipeB"] },
    ],
  };
}

export function witness(id: string, leg: string, item: string, observer: string, from: number, to: number) {
  return { id, observer, leg, item, from, to, observed: 15, delivered: 18, state: "confirmed" };
}

export function evidence() {
  return [
    witness("GOne", "First", "Metric", "Glass", 0, 100),
    witness("GTwo", "First", "Image", "Glass", 0, 100),
    witness("QOne", "First", "Metric", "Quartz", 0, 100),
    witness("QTwo", "First", "Image", "Quartz", 0, 100),
    witness("SOne", "Second", "Metric", "Stone", 10, 70),
    witness("STwo", "Second", "Image", "Stone", 10, 70),
  ];
}

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "survey-fixture-"));
  const path = (name: string) => join(root, name);
  const json = (name: string, data: unknown) => writeFile(path(name), JSON.stringify(data));
  const first = sampling({ leg: "First", device: "Scout", pipe: "PipeA", from: 0, to: 100 });
  const second = sampling({ leg: "Second", device: "Survey", pipe: "PipeB", from: 10, to: 70 });
  await writeFile(path("a.log"), first.source);
  await writeFile(path("b.log"), second.source);
  await json("scope.json", contract());
  await json("sources.json", { sources: [{ channel: "RecorderB", file: "b.log" },
    { channel: "RecorderA", file: "a.log" }] });
  await json("observations.json", { observations: evidence() });
  const input: Inputs = { scope: path("scope.json"), sources: path("sources.json"),
    observations: path("observations.json"), width: 512 };
  return { path, json, first, second, input,
    close: () => rm(root, { recursive: true, force: true }) };
}
