import { collect, integer, label, mapFields, sorted } from "../contracts/scalar.js";
import { read } from "../intake/files.js";
import { digest, saved, saveUnique } from "./audit.js";

interface Request {
  request: string;
  pipe: string;
  zone: string;
  from: number;
  to: number;
  crew: string;
  priority: "normal" | "urgent";
}
interface Crew {
  id: string;
  pipes: Set<string>;
  remaining: number;
}
type Window = { from: number; to: number };
interface Case extends Window {
  request: string;
  crew: string;
  pipe: string;
  zone: string;
  state: "planned" | "complete" | "unknown_zone" | "outside_zone" | "no_crew" | "capacity";
  gaps: Window[];
}

function entries(raw: unknown) {
  const value = mapFields(raw, ["format", "requests", "crews"], "follow-up plan");
  if (value.format !== "survey-followup-plan/1") {
    throw new Error("unsupported follow-up plan");
  }
  const requests: Request[] = collect(value.requests, 4000, raw => {
    const row = mapFields(raw, ["request", "pipe", "zone", "from", "to", "crew", "priority"], "follow-up request");
    const from = integer(row.from, "start of follow-up");
    if (row.priority !== "normal" && row.priority !== "urgent") {
      throw new Error("unknown follow-up priority");
    }
    return { request: label(row.request, "request"), pipe: label(row.pipe, "pipe"), zone: label(row.zone, "zone"),
      from, to: integer(row.to, "end of follow-up", from + 1), crew: label(row.crew, "crew"), priority: row.priority };
  });
  const crews: Crew[] = collect(value.crews, 500, raw => {
    const row = mapFields(raw, ["id", "pipes", "capacity"], "crew");
    return { id: label(row.id, "crew"), remaining: integer(row.capacity, "crew distance capacity"),
      pipes: new Set(collect(row.pipes, 500, value => label(value, "pipe"))) };
  });
  if (new Set(requests.map(row => row.request)).size !== requests.length ||
      new Set(crews.map(row => row.id)).size !== crews.length) {
    throw new Error("duplicate request or crew");
  }
  return { requests, crews };
}

function append(ranges: Window[], next: Window) {
  const last = ranges.at(-1);
  if (last && last.to === next.from) {
    last.to = next.to;
  } else {
    ranges.push(next);
  }
}

export async function followup(archive: string, request: string) {
  const [issued, data] = await Promise.all([saved(archive), read(request)]);
  const { requests, crews } = entries(data);
  const crewIndex = new Map(crews.map(item => [item.id, item]));
  const zones = new Map(issued.report.zones.map(zone => [zone.pipe + "/" + zone.zone, zone]));
  const decisions: Case[] = [];
  for (const item of requests.sort((a, b) => Number(b.priority === "urgent") - Number(a.priority === "urgent") ||
      sorted(a.request, b.request))) {
    const { request, pipe, zone, crew, from, to } = item;
    const base = { request, pipe, zone, crew, from, to };
    const finding = zones.get(pipe + "/" + zone);
    let state: Case["state"];
    const gaps: Window[] = [];
    if (!finding) {
      state = "unknown_zone";
    } else if (finding.from > from || finding.to < to) {
      state = "outside_zone";
    } else {
      for (const piece of finding.pieces) {
        const start = Math.max(from, piece.from);
        const finish = Math.min(to, piece.to);
        if (piece.state !== "covered" && start < finish) {
          append(gaps, { from: start, to: finish });
        }
      }
      const assigned = crewIndex.get(crew);
      const required = gaps.reduce((sum, gap) => sum + gap.to - gap.from, 0);
      if (required === 0) {
        state = "complete";
      } else if (!assigned?.pipes.has(pipe)) {
        state = "no_crew";
      } else if (assigned.remaining < required) {
        state = "capacity";
      } else {
        state = "planned";
        assigned.remaining -= required;
      }
    }
    decisions.push({ ...base, state, gaps });
  }
  return { format: "survey-followup/1", archive: issued.checksum, requestDigest: digest(data),
    decisions, remaining: crews.map(item => ({ crew: item.id, distance: item.remaining })).sort((a, b) => sorted(a.crew, b.crew)) };
}

export async function issueFollowup(archive: string, request: string, destination: string) {
  const plan = await followup(archive, request);
  const envelope = { checksum: digest(plan), plan };
  await saveUnique(destination, envelope);
  return envelope;
}

export async function verifyFollowup(archive: string, request: string, destination: string) {
  const saved = mapFields(await read(destination), ["checksum", "plan"], "follow-up archive");
  if (digest(saved.plan) !== saved.checksum || digest(await followup(archive, request)) !== saved.checksum) {
    throw new Error("follow-up plan does not reproduce");
  }
  return { verified: true, checksum: saved.checksum };
}
