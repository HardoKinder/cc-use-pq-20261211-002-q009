import { sorted } from "../contracts/scalar.js";
import { saved } from "./audit.js";

type Categories = {
  complete: number;
  noMeasurement: number;
  noImage: number;
  insufficientWitnesses: number;
  contradictoryEvidence: number;
};

function categories(): Categories {
  return { complete: 0, noMeasurement: 0, noImage: 0, insufficientWitnesses: 0, contradictoryEvidence: 0 };
}

export async function summary(archive: string, selectedPipe?: string) {
  const { report, checksum } = await saved(archive);
  const byPipe = new Map<string, Categories>();
  const coverage = new Map<string, Set<string>>();
  const outstanding = [];
  for (const zone of report.zones) {
    if (selectedPipe && zone.pipe !== selectedPipe) {
      continue;
    }
    const totals = byPipe.get(zone.pipe) ?? categories();
    const witness = coverage.get(zone.pipe) ?? new Set<string>();
    for (const piece of zone.pieces) {
      const distance = piece.to - piece.from;
      switch (piece.state) {
        case "covered":
          totals.complete += distance;
          for (const id of [...(piece.image?.witnesses ?? []), ...(piece.measurement?.witnesses ?? [])]) {
            witness.add(id);
          }
          break;
        case "no_measurement":
          totals.noMeasurement += distance;
          break;
        case "no_image":
          totals.noImage += distance;
          break;
        case "insufficient_witnesses":
          totals.insufficientWitnesses += distance;
          break;
        case "contradictory_evidence":
          totals.contradictoryEvidence += distance;
      }
    }
    byPipe.set(zone.pipe, totals);
    coverage.set(zone.pipe, witness);
    if (zone.state === "incomplete") {
      outstanding.push({ pipe: zone.pipe, zone: zone.zone, length: zone.to - zone.from, covered: zone.covered });
    }
  }
  if (selectedPipe && !byPipe.has(selectedPipe)) {
    throw new Error("selected pipe does not appear in archived inspection scope");
  }
  const rows = [...byPipe].sort(([a], [b]) => sorted(a, b)).map(([pipe, byFinding]) => ({
    pipe, byFinding, witnesses: [...coverage.get(pipe)!].sort(sorted),
    legs: report.sessions.filter(row => row.pipe === pipe).map(row => ({ id: row.id, disposition: row.status })),
  }));
  return { audit: checksum, edition: report.edition, cutoff: report.cutoff, rows, outstanding };
}
