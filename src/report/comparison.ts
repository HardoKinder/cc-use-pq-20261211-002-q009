import type { Finding } from "../survey/coverage.js";
import { sorted } from "../contracts/scalar.js";
import { digest, saved } from "./audit.js";

type Piece = Finding["pieces"][number];
type Difference = {
  from: number;
  to: number;
  fromState: string;
  toState: string;
  evidenceChanged: boolean;
};

function signatures(piece?: Piece) {
  return [piece?.image ?? null, piece?.measurement ?? null].map(value => value
    ? [value.leg, value.item, value.device, value.origin, value.witnesses] : null);
}

function rangeChanges(old: Finding | undefined, next: Finding | undefined) {
  const before = old?.pieces ?? [];
  const after = next?.pieces ?? [];
  const boundaries = new Set<number>();
  for (const item of [...before, ...after]) {
    boundaries.add(item.from);
    boundaries.add(item.to);
  }
  const points = [...boundaries].sort((a, b) => a - b);
  const differences: Difference[] = [];
  let oldIndex = 0;
  let nextIndex = 0;
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1];
    const to = points[i];
    while (oldIndex < before.length && before[oldIndex].to <= from) {
      oldIndex++;
    }
    while (nextIndex < after.length && after[nextIndex].to <= from) {
      nextIndex++;
    }
    const past = before[oldIndex]?.from <= from ? before[oldIndex] : undefined;
    const present = after[nextIndex]?.from <= from ? after[nextIndex] : undefined;
    const fromState = past?.state ?? "out_of_scope";
    const toState = present?.state ?? "out_of_scope";
    const evidenceChanged = digest(signatures(past)) !== digest(signatures(present));
    if (fromState === toState && !evidenceChanged) {
      continue;
    }
    const last = differences.at(-1);
    if (last?.to === from && last.fromState === fromState && last.toState === toState &&
        last.evidenceChanged === evidenceChanged) {
      last.to = to;
    } else {
      differences.push({ from, to, fromState, toState, evidenceChanged });
    }
  }
  return differences;
}

export async function compareAudits(before: string, after: string) {
  const [initial, current] = await Promise.all([saved(before), saved(after)]);
  if (initial.report.cutoff > current.report.cutoff) {
    throw new Error("later inspection predates the initial one");
  }
  const group = (value: typeof initial) => new Map(value.report.zones.map(row => [row.pipe + "/" + row.zone, row]));
  const old = group(initial);
  const next = group(current);
  const findings = [...new Set([...old.keys(), ...next.keys()])].sort(sorted).map(key => {
    const a = old.get(key);
    const b = next.get(key);
    return { pipe: (a ?? b)!.pipe, zone: (a ?? b)!.zone, comparability: !a || !b ? "scope_changed"
      : a.from === b.from && a.to === b.to ? "same_bounds" : "different_bounds",
    initialCoverage: a?.covered ?? null, currentCoverage: b?.covered ?? null, differences: rangeChanges(a, b) };
  });
  return { before: initial.checksum, after: current.checksum,
    changedScope: initial.report.scopeDigest !== current.report.scopeDigest, findings };
}
