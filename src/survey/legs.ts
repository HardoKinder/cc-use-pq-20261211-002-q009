import type { Scope } from "../contracts/scope.js";
import { encode, sorted } from "../contracts/scalar.js";
import type { SampleEvent } from "../intake/sample.js";
import type { SourceRange } from "../intake/delimited.js";

type Sample = Extract<SampleEvent, { type: "sample" }>;
type Start = Extract<SampleEvent, { type: "begin" }>;

export interface Leg {
  id: string;
  device: string;
  pipe: string;
  status: "open" | "complete" | "partial" | "disputed";
  from: number;
  to?: number;
  origin: SourceRange;
  samples: Sample[];
}
export interface Rejected {
  leg: string;
  sequence: number;
  reason: "duplicate" | "conflict" | "gap" | "after_close" | "bad_begin" |
    "out_of_order" | "outside_track" | "device_expired" | "sample_reused";
  span: SourceRange;
}
function identity(event: SampleEvent) {
  const { span: _source, received: _received, ...payload } = event;
  return encode(payload);
}

function compare(a: SampleEvent, b: SampleEvent) {
  return a.received - b.received || sorted(a.span.channel, b.span.channel) || a.span.start - b.span.start;
}

function authorize(event: Start, scope: Scope): boolean {
  const device = scope.devices.get(event.device);
  return !!device?.pipes.includes(event.pipe) && device.from <= event.time && event.time < device.to;
}

function assemble(id: string, groups: Map<number, SampleEvent[]>, scope: Scope, rejected: Rejected[]): Leg | undefined {
  let leg: Leg | undefined;
  let blocked = false;
  let expected = 1;
  let last = 0;
  const seenSamples = new Set<string>();
  function reject(event: SampleEvent, reason: Rejected["reason"]) {
    rejected.push({ leg: id, sequence: event.sequence, span: event.span, reason });
  }

  for (const [number, copies] of [...groups].sort(([a], [b]) => a - b)) {
    copies.sort(compare);
    const [event, ...duplicates] = copies;
    if (leg?.status === "complete" || leg?.status === "partial" || blocked || number !== expected) {
      const reason = leg?.status === "complete" || leg?.status === "partial" ? "after_close" : "gap";
      for (const row of copies) {
        reject(row, reason);
      }
      continue;
    }
    if (duplicates.some(copy => identity(copy) !== identity(event))) {
      if (leg) {
        leg.status = "disputed";
      }
      blocked = true;
      for (const row of copies) {
        reject(row, "conflict");
      }
      continue;
    }
    for (const row of duplicates) {
      reject(row, "duplicate");
    }
    if (!leg) {
      if (event.type !== "begin" || !authorize(event, scope)) {
        reject(event, "bad_begin");
        blocked = true;
        continue;
      }
      leg = { id, device: event.device, pipe: event.pipe, status: "open", from: event.time,
        origin: event.span, samples: [] };
    } else if (event.time < last || event.type === "begin") {
      reject(event, "out_of_order");
      blocked = true;
      continue;
    } else if (event.type === "sample") {
      const device = scope.devices.get(leg.device)!;
      const track = scope.pipes.get(leg.pipe)!;
      if (event.time >= device.to) {
        reject(event, "device_expired");
      } else if (event.to > track.length) {
        reject(event, "outside_track");
      } else if (seenSamples.has(event.item)) {
        reject(event, "sample_reused");
      } else {
        seenSamples.add(event.item);
        leg.samples.push(event);
      }
    } else {
      leg.status = event.disposition;
      leg.to = event.time;
    }
    last = event.time;
    expected++;
  }
  return leg;
}

export function legs(events: readonly SampleEvent[], scope: Scope, cutoff: number) {
  const items = new Map<string, Map<number, SampleEvent[]>>();
  for (const event of events) {
    if (event.received > cutoff) {
      continue;
    }
    const group = items.get(event.leg) ?? new Map<number, SampleEvent[]>();
    const copies = group.get(event.sequence) ?? [];
    copies.push(event);
    group.set(event.sequence, copies);
    items.set(event.leg, group);
  }
  const rejected: Rejected[] = [];
  const sessions = [...items.keys()].sort(sorted).flatMap(name => {
    const leg = assemble(name, items.get(name)!, scope, rejected);
    return leg ? [leg] : [];
  });
  return { sessions, rejected };
}
