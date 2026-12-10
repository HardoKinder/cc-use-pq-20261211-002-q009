import type { Scope, Track, Zone } from "../contracts/scope.js";
import { sorted } from "../contracts/scalar.js";
import type { Leg } from "./legs.js";
import type { Evidence, Observation } from "./observations.js";
import type { SourceRange } from "../intake/delimited.js";

type Sample = Leg["samples"][number];
interface Candidate {
  sample: Sample;
  leg: Leg;
  observations: Observation[];
  contested: boolean;
}

interface SelectedEvidence {
  leg: string;
  item: string;
  device: string;
  origin: SourceRange;
  witnesses: string[];
}

interface Piece {
  from: number;
  to: number;
  state: "covered" | "no_measurement" | "no_image" | "insufficient_witnesses" | "contradictory_evidence";
  measurement?: SelectedEvidence;
  image?: SelectedEvidence;
}

export interface Finding {
  pipe: string;
  zone: string;
  from: number;
  to: number;
  state: "complete" | "incomplete";
  covered: number;
  pieces: Piece[];
}

function key(sample: Pick<Sample, "leg" | "item">) {
  return sample.leg + "/" + sample.item;
}

function candidates(sessions: Leg[], evidence: Evidence) {
  const contest = new Set(evidence.conflicts);
  const observations = new Map<string, Observation[]>();
  for (const receipt of evidence.acknowledgments) {
    const tag = receipt.leg + "/" + receipt.item;
    const list = observations.get(tag) ?? [];
    list.push(receipt);
    observations.set(tag, list);
  }
  const byPipe = new Map<string, Candidate[]>();
  for (const leg of sessions) {
    if (leg.status !== "complete") {
      continue;
    }
    const list = byPipe.get(leg.pipe) ?? [];
    for (const sample of leg.samples) {
      const id = key(sample);
      list.push({ sample, leg, observations: observations.get(id) ?? [], contested: contest.has(id) });
    }
    byPipe.set(leg.pipe, list);
  }
  return byPipe;
}

function orderCandidate(a: Candidate, b: Candidate) {
  return b.sample.time - a.sample.time || sorted(a.leg.id, b.leg.id) || sorted(a.sample.item, b.sample.item);
}

function select(list: Candidate[], from: number, to: number, scope: Scope, needed: number) {
  let contradictory = false;
  for (const row of list.sort(orderCandidate)) {
    const witnesses = row.observations.filter(vote => vote.from <= from && vote.to >= to);
    if (row.contested || row.sample.outcome !== "usable" || witnesses.some(vote => vote.state === "obscured")) {
      contradictory = true;
      continue;
    }
    const distinct = new Map<string, string>();
    for (const vote of witnesses) {
      const team = scope.observers.get(vote.observer)!.team;
      const prior = distinct.get(team);
      if (!prior || sorted(vote.observer, prior) < 0) {
        distinct.set(team, vote.observer);
      }
    }
    if (distinct.size >= needed) {
      return { contradictory, evidence: { leg: row.leg.id, item: row.sample.item,
        device: row.leg.device, origin: row.sample.span, witnesses: [...distinct.values()].sort(sorted) } };
    }
  }
  return { contradictory, evidence: undefined };
}

function boundaries(zone: Zone, range: Candidate[]) {
  const points = new Set([zone.from, zone.to]);
  function add(position: number) {
    if (position > zone.from && position < zone.to) {
      points.add(position);
    }
  }
  for (const { sample, observations } of range) {
    add(sample.from);
    add(sample.to);
    for (const item of observations) {
      add(item.from);
      add(item.to);
    }
  }
  if (points.size > 20_000) {
    throw new Error("too many coverage boundary positions in one zone");
  }
  return [...points].sort((a, b) => a - b);
}

function scan(track: Track, zone: Zone, list: Candidate[], scope: Scope): Finding {
  const range = list.filter(item => item.sample.from < zone.to && item.sample.to > zone.from);
  const points = boundaries(zone, range);
  const pieces: Piece[] = [];
  let covered = 0;
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1];
    const to = points[i];
    const active = range.filter(item => item.sample.from <= from && item.sample.to >= to);
    const measurements = active.filter(item => item.sample.channel === "measurement");
    const images = active.filter(item => item.sample.channel === "image");
    const measurement = select(measurements, from, to, scope, zone.witnesses);
    const image = select(images, from, to, scope, zone.witnesses);
    const base = { from, to };
    if (measurement.evidence && image.evidence) {
      pieces.push({ ...base, state: "covered", measurement: measurement.evidence, image: image.evidence });
      covered += to - from;
    } else {
      const state = measurements.length === 0 ? "no_measurement"
        : images.length === 0 ? "no_image"
        : measurement.contradictory || image.contradictory ? "contradictory_evidence" : "insufficient_witnesses";
      pieces.push({ ...base, state });
    }
  }
  return { pipe: track.id, zone: zone.zone, from: zone.from, to: zone.to, covered,
    state: covered === zone.to - zone.from ? "complete" : "incomplete", pieces };
}

export function coverage(scope: Scope, sessions: Leg[], evidence: Evidence): Finding[] {
  const byPipe = candidates(sessions, evidence);
  return [...scope.pipes.values()].sort((a, b) => sorted(a.id, b.id))
    .flatMap(track => track.zones.map(zone => scan(track, zone, byPipe.get(track.id) ?? [], scope)));
}
