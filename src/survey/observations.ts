import { collect, encode, integer, label, mapFields, sorted } from "../contracts/scalar.js";
import type { Scope } from "../contracts/scope.js";
import type { Leg } from "./legs.js";

export interface Observation {
  id: string;
  observer: string;
  leg: string;
  item: string;
  from: number;
  to: number;
  observed: number;
  delivered: number;
  state: "confirmed" | "obscured";
}

export interface Evidence {
  acknowledgments: Observation[];
  duplicates: number;
  conflicts: string[];
  ignored: Array<{ id: string; reason: "unknown_sample" | "observer_scope" | "outside_sample" }>;
}

function row(raw: unknown): Observation {
  const data = mapFields(raw, ["id", "observer", "leg", "item", "from", "to", "observed", "delivered", "state"], "observer receipt");
  if (data.state !== "confirmed" && data.state !== "obscured") {
    throw new Error("unknown observer disposition");
  }
  const from = integer(data.from, "observation start");
  const observed = integer(data.observed, "observed minute");
  return { id: label(data.id, "receipt"), observer: label(data.observer, "observer"),
    leg: label(data.leg, "observed leg"), item: label(data.item, "observed item"), from,
    to: integer(data.to, "observation end", from + 1), observed,
    delivered: integer(data.delivered, "receipt minute", observed), state: data.state };
}

export function observations(raw: unknown): Observation[] {
  const data = mapFields(raw, ["observations"], "observer submission");
  return collect(data.observations, 40_000, row);
}

function sampleKey(value: Pick<Observation, "leg" | "item">) {
  return value.leg + "/" + value.item;
}

export function checkObservations(rows: Observation[], sessions: Leg[], scope: Scope, cutoff: number): Evidence {
  const targets = new Map(sessions.flatMap(leg => leg.samples.map(sample => [sampleKey(sample), { leg, sample }] as const)));
  const grouped = new Map<string, Observation[]>();
  for (const receipt of rows.filter(item => item.delivered <= cutoff)) {
    const key = receipt.observer + "/" + receipt.id;
    const group = grouped.get(key) ?? [];
    group.push(receipt);
    grouped.set(key, group);
  }
  const acknowledgments: Observation[] = [];
  const conflicts = new Set<string>();
  const ignored: Evidence["ignored"] = [];
  let duplicates = 0;
  for (const key of [...grouped.keys()].sort(sorted)) {
    const copies = grouped.get(key)!.sort((a, b) => a.delivered - b.delivered);
    const [receipt, ...rest] = copies;
    const semantic = ({ delivered: _minute, ...body }: Observation) => encode(body);
    if (rest.some(item => semantic(item) !== semantic(receipt))) {
      for (const item of copies) {
        conflicts.add(sampleKey(item));
      }
      continue;
    }
    duplicates += rest.length;
    const target = targets.get(sampleKey(receipt));
    if (!target) {
      ignored.push({ id: key, reason: "unknown_sample" });
    } else if (!scope.observers.get(receipt.observer)?.pipes.includes(target.leg.pipe)) {
      ignored.push({ id: key, reason: "observer_scope" });
    } else if (receipt.from < target.sample.from || receipt.to > target.sample.to || receipt.observed < target.sample.time) {
      ignored.push({ id: key, reason: "outside_sample" });
    } else {
      acknowledgments.push(receipt);
    }
  }
  return { acknowledgments, duplicates, conflicts: [...conflicts].sort(sorted), ignored };
}
