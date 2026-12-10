import { byKey, collect, integer, label, mapFields, sorted } from "./scalar.js";

export interface Track {
  id: string;
  length: number;
  zones: Zone[];
}
export interface Zone {
  zone: string;
  from: number;
  to: number;
  witnesses: number;
}
export interface Device {
  device: string;
  pipes: string[];
  from: number;
  to: number;
}
export interface Observer {
  observer: string;
  team: string;
  pipes: string[];
}
export interface Scope {
  edition: string;
  pipes: Map<string, Track>;
  devices: Map<string, Device>;
  observers: Map<string, Observer>;
}

function pipe(raw: unknown): Track {
  const data = mapFields(raw, ["id", "length", "zones"], "pipe");
  const length = integer(data.length, "pipe length", 1);
  const zones = collect(data.zones, 500, raw => {
    const entry = mapFields(raw, ["zone", "from", "to", "witnesses"], "pipe zone");
    const from = integer(entry.from, "zone start", 0, length - 1);
    return { zone: label(entry.zone, "zone"), from,
      to: integer(entry.to, "zone end", from + 1, length), witnesses: integer(entry.witnesses, "minimum witnesses", 1, 20) };
  }).sort((a, b) => a.from - b.from || a.to - b.to || sorted(a.zone, b.zone));
  byKey(zones, zone => zone.zone);
  for (let i = 1; i < zones.length; i++) {
    if (zones[i].from < zones[i - 1].to) {
      throw new Error("zones overlap in one pipe");
    }
  }
  if (zones.length === 0) {
    throw new Error("pipe has no review zones");
  }
  return { id: label(data.id, "pipe"), length, zones };
}

function access(raw: unknown, pipes: Map<string, Track>) {
  const items = collect(raw, 500, value => label(value, "authorized pipe"));
  const set = new Set(items);
  if (set.size !== items.length || set.size === 0 || items.some(item => !pipes.has(item))) {
    throw new Error("access list contains invalid pipes");
  }
  return [...set].sort(sorted);
}

export function scope(raw: unknown): Scope {
  const data = mapFields(raw, ["format", "edition", "pipes", "devices", "observers"], "survey scope");
  if (data.format !== "survey-scope/1") {
    throw new Error("invalid survey scope format");
  }
  const pipes = byKey(collect(data.pipes, 400, pipe), value => value.id);
  const devices = byKey(collect(data.devices, 1000, raw => {
    const row = mapFields(raw, ["device", "pipes", "from", "to"], "device");
    const from = integer(row.from, "calibration begins");
    return { device: label(row.device, "device"), pipes: access(row.pipes, pipes), from,
      to: integer(row.to, "calibration ends", from + 1) };
  }), value => value.device);
  const observers = byKey(collect(data.observers, 1000, raw => {
    const row = mapFields(raw, ["observer", "team", "pipes"], "observer");
    return { observer: label(row.observer, "observer"), team: label(row.team, "team"),
      pipes: access(row.pipes, pipes) };
  }), value => value.observer);
  return { edition: label(data.edition, "survey edition"), pipes, devices, observers };
}
