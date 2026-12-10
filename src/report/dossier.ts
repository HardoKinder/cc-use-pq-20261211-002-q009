import { collect, integer, label, mapFields, sorted } from "../contracts/scalar.js";
import { read } from "../intake/files.js";
import { digest, saved, saveUnique } from "./audit.js";

interface Consignment {
  pipe: string;
  zone: string;
  from: number;
  to: number;
}
interface Packet {
  purpose: string;
  digest: string;
  cutoff: number;
  pieces: Consignment[];
}
function request(value: unknown): Packet {
  const row = mapFields(value, ["format", "purpose", "archive", "cutoff", "pieces"], "dossier selection");
  if (row.format !== "survey-dossier-selection/1" || typeof row.archive !== "string" ||
      !/^[0-9a-f]{64}$/.test(row.archive)) {
    throw new Error("invalid dossier selection format");
  }
  const pieces = collect(row.pieces, 3000, raw => {
    const line = mapFields(raw, ["pipe", "zone", "from", "to"], "dossier interval");
    const from = integer(line.from, "dossier start");
    return { pipe: label(line.pipe, "pipe"), zone: label(line.zone, "zone"), from,
      to: integer(line.to, "dossier end", from + 1) };
  }).sort((a, b) => sorted(a.pipe, b.pipe) || sorted(a.zone, b.zone) || a.from - b.from || a.to - b.to);
  if (!pieces.length) {
    throw new Error("no intervals requested");
  }
  for (let i = 1; i < pieces.length; i++) {
    const a = pieces[i - 1];
    const b = pieces[i];
    if (a.pipe === b.pipe && a.zone === b.zone && a.to > b.from) {
      throw new Error("dossier repeats an interval");
    }
  }
  return { purpose: label(row.purpose, "dossier purpose"), digest: row.archive,
    cutoff: integer(row.cutoff, "dossier date"), pieces };
}

export async function dossier(archive: string, selection: string) {
  const [prior, order] = await Promise.all([saved(archive), read(selection)]);
  const picked = request(order);
  if (picked.digest !== prior.checksum || picked.cutoff < prior.report.cutoff) {
    throw new Error("dossier proposal does not match this audit");
  }
  const zones = new Map(prior.report.zones.map(row => [row.pipe + "/" + row.zone, row]));
  const fulfilled = [];
  const gaps = [];
  for (const interval of picked.pieces) {
    const found = zones.get(interval.pipe + "/" + interval.zone);
    if (!found || found.from > interval.from || found.to < interval.to) {
      gaps.push({ ...interval, reason: "outside_zone" });
      continue;
    }
    const approved = [];
    const missing = [];
    for (const piece of found.pieces) {
      const from = Math.max(interval.from, piece.from);
      const to = Math.min(interval.to, piece.to);
      if (from >= to) {
        continue;
      }
      if (piece.state !== "covered" || !piece.image || !piece.measurement) {
        missing.push({ from, to, state: piece.state });
      } else {
        approved.push({ from, to, image: piece.image, measurement: piece.measurement });
      }
    }
    if (missing.length) {
      gaps.push({ ...interval, reason: "coverage_gap", missing });
    } else {
      fulfilled.push({ ...interval, approved });
    }
  }
  const stamped = new Set<string>();
  for (const row of fulfilled) {
    for (const piece of row.approved) {
      stamped.add(piece.image.origin.channel);
      stamped.add(piece.measurement.origin.channel);
    }
  }
  return { format: "survey-dossier/1", audit: prior.checksum, purpose: picked.purpose, at: picked.cutoff,
    selection: digest(order), fulfilled, gaps, stamps: prior.report.stamps.filter(row => stamped.has(row.channel)) };
}

export async function issueDossier(archive: string, selection: string, destination: string) {
  const material = await dossier(archive, selection);
  const envelope = { checksum: digest(material), material };
  await saveUnique(destination, envelope);
  return envelope;
}

export async function verifyDossier(archive: string, selection: string, destination: string) {
  const envelope = mapFields(await read(destination), ["checksum", "material"], "dossier archive");
  const material = mapFields(envelope.material, ["format", "audit", "purpose", "at", "selection", "fulfilled", "gaps", "stamps"], "archived dossier");
  if (material.format !== "survey-dossier/1" || digest(material) !== envelope.checksum) {
    throw new Error("dossier content and checksum differ");
  }
  const rebuilt = await dossier(archive, selection);
  if (rebuilt.audit !== material.audit || rebuilt.selection !== material.selection) {
    throw new Error("dossier was issued from a different audit or selection");
  }
  if (digest(rebuilt) !== envelope.checksum) {
    throw new Error("dossier cannot be reproduced");
  }
  return { verified: true, checksum: envelope.checksum, intervals: rebuilt.fulfilled.length };
}
