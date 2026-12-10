import { collect, integer, label, mapFields, sorted } from "../contracts/scalar.js";
import { read } from "../intake/files.js";
import { digest, saved, saveUnique } from "./audit.js";

interface Check {
  check: string;
  inspector: string;
  pipe: string;
  zone: string;
  from: number;
  to: number;
  image: string;
  metric: string;
  observed: number;
  received: number;
  result: "agrees" | "different";
}
interface Inspector {
  label: string;
  jurisdiction: string[];
}

function parseCheck(raw: unknown): Check {
  const row = mapFields(raw, ["check", "inspector", "pipe", "zone", "from", "to", "image", "metric",
    "observed", "received", "result"], "physical spot check");
  if (row.result !== "agrees" && row.result !== "different") {
    throw new Error("invalid spot check disposition");
  }
  const from = integer(row.from, "start of spot check");
  const observed = integer(row.observed, "observed minute");
  return { check: label(row.check, "inspection receipt"), inspector: label(row.inspector, "inspector"),
    pipe: label(row.pipe, "pipe"), zone: label(row.zone, "zone"), from,
    to: integer(row.to, "end of spot check", from + 1), image: label(row.image, "image"),
    metric: label(row.metric, "measurement"), observed,
    received: integer(row.received, "receipt minute", observed), result: row.result };
}

function inspectors(raw: unknown) {
  const entries: Inspector[] = collect(raw, 200, raw => {
    const row = mapFields(raw, ["label", "jurisdiction"], "spot inspector");
    const jurisdiction = collect(row.jurisdiction, 250, item => label(item, "inspector scope"));
    if (!jurisdiction.length || new Set(jurisdiction).size !== jurisdiction.length) {
      throw new Error("invalid inspector jurisdiction");
    }
    return { label: label(row.label, "inspector label"), jurisdiction };
  });
  if (entries.length !== new Set(entries.map(item => item.label)).size) {
    throw new Error("duplicate inspector");
  }
  return new Map(entries.map(item => [item.label, item]));
}

type Data = Awaited<ReturnType<typeof saved>>["report"];
type Finding = Data["zones"][number];
interface Result {
  check: string;
  pipe: string;
  zone: string;
  from: number;
  to: number;
  state: "verified" | "conflict" | "outside_scope" | "missing_coverage" | "replaced_sample" | "manual_difference";
}

function inspect(entry: Check, zone: Finding | undefined, permitted: boolean): Result["state"] {
  if (!zone || !permitted || entry.from < zone.from || entry.to > zone.to) {
    return "outside_scope";
  }
  const pieces = zone.pieces.filter(piece => piece.from < entry.to && entry.from < piece.to);
  if (pieces.length === 0 || pieces.some(piece => piece.state !== "covered")) {
    return "missing_coverage";
  }
  if (pieces.some(piece => piece.image?.item !== entry.image || piece.measurement?.item !== entry.metric)) {
    return "replaced_sample";
  }
  if (entry.result === "different") {
    return "manual_difference";
  }
  return "verified";
}

export async function siteCheck(report: string, packet: string, cutoff: number) {
  const [archive, raw] = await Promise.all([saved(report), read(packet)]);
  const input = mapFields(raw, ["format", "audit", "checks", "inspectors"], "site packet");
  if (input.format !== "survey-site/1" || input.audit !== archive.checksum) {
    throw new Error("spot checks refer to another audit");
  }
  integer(cutoff, "spot-check cutoff", archive.report.cutoff);
  const permitted = inspectors(input.inspectors);
  const zones = new Map(archive.report.zones.map(row => [row.pipe + "/" + row.zone, row]));
  const buckets = new Map<string, Check[]>();
  const ignored = [];
  for (const item of collect(input.checks, 20_000, parseCheck)) {
    if (item.received > cutoff) {
      continue;
    }
    if (item.observed < archive.report.cutoff) {
      ignored.push({ check: item.check, reason: "before_signed_audit" });
      continue;
    }
    const key = item.inspector + "/" + item.check;
    const list = buckets.get(key) ?? [];
    list.push(item);
    buckets.set(key, list);
  }
  const results: Result[] = [];
  for (const key of [...buckets.keys()].sort(sorted)) {
    const entries = buckets.get(key)!;
    entries.sort((a, b) => a.received - b.received);
    const first = entries[0];
    const semantic = ({ received: _minute, ...row }: Check) => digest(row);
    const id = first.pipe + "/" + first.zone;
    const state = entries.some(item => semantic(item) !== semantic(first)) ? "conflict"
      : inspect(first, zones.get(id), !!permitted.get(first.inspector)?.jurisdiction.includes(first.pipe));
    results.push({ check: key, pipe: first.pipe, zone: first.zone, from: first.from, to: first.to, state });
  }
  return { format: "survey-spot-report/1", audit: archive.checksum, cutoff, packet: digest(raw),
    results, ignored: ignored.sort((a, b) => sorted(a.check, b.check)) };
}

export async function saveSiteCheck(report: string, packet: string, cutoff: number, out: string) {
  const result = await siteCheck(report, packet, cutoff);
  const envelope = { checksum: digest(result), result };
  await saveUnique(out, envelope);
  return envelope;
}

export async function verifySiteCheck(report: string, packet: string, out: string) {
  const archive = mapFields(await read(out), ["checksum", "result"], "spot-check archive");
  const result = mapFields(archive.result, ["format", "audit", "cutoff", "packet", "results", "ignored"], "archived spot check");
  if (result.format !== "survey-spot-report/1" || digest(result) !== archive.checksum ||
      digest(await siteCheck(report, packet, integer(result.cutoff, "archived cutoff"))) !== archive.checksum) {
    throw new Error("spot check results differ from the archived originals");
  }
  return { verified: true, checksum: archive.checksum };
}
