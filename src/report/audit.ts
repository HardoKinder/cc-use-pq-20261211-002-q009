import { randomUUID } from "node:crypto";
import { open, link, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { checksum, encode, integer, mapFields } from "../contracts/scalar.js";
import { scope } from "../contracts/scope.js";
import { original, read, receive } from "../intake/files.js";
import { coverage } from "../survey/coverage.js";
import { legs } from "../survey/legs.js";
import { checkObservations, observations } from "../survey/observations.js";

export interface Inputs {
  scope: string;
  sources: string;
  observations: string;
  width: number;
}

export function digest(value: unknown) {
  return checksum(encode(value));
}

export async function report(input: Inputs, cutoff: number) {
  integer(cutoff, "report cutoff");
  const [rules, checks, sources] = await Promise.all([
    read(input.scope), read(input.observations), receive(input.sources, input.width),
  ]);
  const contract = scope(rules);
  const { sessions, rejected } = legs(sources.events, contract, cutoff);
  const witnesses = checkObservations(observations(checks), sessions, contract, cutoff);
  return { format: "survey-audit/1", edition: contract.edition, cutoff,
    scopeDigest: digest(rules), observationDigest: digest(checks), stamps: sources.stamps,
    sessions, rejected, intake: sources.issues, witnesses, zones: coverage(contract, sessions, witnesses) };
}

type Report = Awaited<ReturnType<typeof report>>;

export async function saveUnique(destination: string, value: unknown) {
  const temporary = join(dirname(destination), "." + basename(destination) + "." + randomUUID());
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temporary, destination);
  } finally {
    await unlink(temporary);
  }
}

export async function save(input: Inputs, cutoff: number, destination: string) {
  const data = await report(input, cutoff);
  const envelope = { report: data, checksum: digest(data) };
  await saveUnique(destination, envelope);
  return envelope;
}

export async function saved(destination: string): Promise<{ report: Report; checksum: string }> {
  const archived = mapFields(await read(destination), ["report", "checksum"], "archive");
  const body = mapFields(archived.report, ["format", "edition", "cutoff", "scopeDigest", "observationDigest",
    "stamps", "sessions", "rejected", "intake", "witnesses", "zones"], "archived survey");
  if (body.format !== "survey-audit/1" || digest(body) !== archived.checksum ||
      !Array.isArray(body.stamps) || !Array.isArray(body.sessions) || !Array.isArray(body.zones)) {
    throw new Error("the archive does not match its checksum or format");
  }
  integer(body.cutoff, "archived cutoff");
  return { report: body as unknown as Report, checksum: String(archived.checksum) };
}

export async function verify(input: Inputs, archivedFile: string) {
  const envelope = await saved(archivedFile);
  if (digest(await report(input, envelope.report.cutoff)) !== envelope.checksum) {
    throw new Error("archive differs from replayed sampling evidence");
  }
  return { verified: true, checksum: envelope.checksum };
}

export async function evidence(archivedFile: string, sources: string, leg: string, item: string) {
  const { report } = await saved(archivedFile);
  const sample = report.sessions.find(entry => entry.id === leg)?.samples.find(row => row.item === item);
  if (!sample) {
    throw new Error("sample is absent from the archived survey");
  }
  const stamp = report.stamps.find(row => row.channel === sample.span.channel);
  if (!stamp) {
    throw new Error("archived sample has no stamped channel");
  }
  return { sample, originalBase64: await original(sources, stamp, sample.span) };
}
