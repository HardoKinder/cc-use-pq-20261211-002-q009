import { integer, label, mapFields, sorted } from "../contracts/scalar.js";
import {
  grant as parseGrant,
  HandoffError,
  intersectWindows,
  mergeWindows,
  permissionState,
  subtractWindows,
  type Grant,
  type GrantPermission,
  type PermissionState,
  type TransferState,
  type Window,
} from "../contracts/grant.js";
import type { SourceRange } from "../intake/delimited.js";
import { original, read, type StreamStamp } from "../intake/files.js";
import { digest, saved, saveUnique } from "./audit.js";

export { HandoffError, parseGrant, intersectWindows, mergeWindows, permissionState, subtractWindows };
export type { Grant, GrantPermission, PermissionState, TransferState, Window };

/**
 * Partner handoff (公开交接).
 *
 * The audit archive already decides which mileage pieces are *evidenced*: a
 * covered piece has a usable measurement and an independent image, each
 * witnessed by enough distinct teams. A viewing grant decides which of those
 * pieces the coordinator is allowed to show the partner. The public handoff is
 * exactly the intersection of the two; every covered cross-material span that
 * lies outside an active (fully transferred) grant is reported as internal
 * review material instead.
 *
 * The scoped readback only ever resolves samples attested inside a released
 * span. Presenting a different measurement is distinguishable from jumping to
 * an original outside the granted scope via two stable error codes.
 */

export interface MaterialRef {
  leg: string;
  item: string;
  device: string;
  origin: SourceRange;
  witnesses: string[];
}

export interface ApprovedSpan extends Window {
  image: MaterialRef;
  measurement: MaterialRef;
}

export interface FulfilledPermission extends Window {
  permission: string;
  pipe: string;
  zone: string;
  approved: ApprovedSpan[];
}

export interface HandoffGap extends Window {
  permission?: string;
  pipe: string;
  zone: string;
  reason: "unknown_zone" | "outside_zone" | "coverage_gap";
  missing?: Array<Window & { state: string }>;
}

export interface InternalRegion extends Window {
  pipe: string;
  zone: string;
  reason: "cross_material_unlicensed";
  measurement: MaterialRef;
  image: MaterialRef;
}

export interface PermissionRow extends Window {
  id: string;
  pipe: string;
  zone: string;
  state: "active" | "incomplete_transfer" | "future_delivery";
}

export interface HandoffMaterial {
  format: "survey-handoff/1";
  audit: string;
  grantDigest: string;
  partner: string;
  coordinator?: string;
  at: number;
  fulfilled: FulfilledPermission[];
  gaps: HandoffGap[];
  internal: InternalRegion[];
  permissions: PermissionRow[];
  pending: PermissionRow[];
  stamps: StreamStamp[];
  // Convenience aliases for the same public collection.
  released: FulfilledPermission[];
  public: FulfilledPermission[];
  internalRegions: InternalRegion[];
  grants: PermissionRow[];
}

type Archive = Awaited<ReturnType<typeof saved>>;
type Report = Archive["report"];
type ZoneFinding = Report["zones"][number];
type Piece = ZoneFinding["pieces"][number];
type EvidenceRef = NonNullable<Piece["measurement"]>;
type CoveredPiece = Piece & {
  state: "covered";
  image: EvidenceRef;
  measurement: EvidenceRef;
};

function materialRef(value: EvidenceRef): MaterialRef {
  return { leg: value.leg, item: value.item, device: value.device,
    origin: value.origin, witnesses: [...value.witnesses].sort(sorted) };
}

function permissionRow(item: GrantPermission, cutoff: number): PermissionRow {
  return { id: item.id, pipe: item.pipe, zone: item.zone, from: item.from, to: item.to,
    state: permissionState(item, cutoff) };
}

interface Evaluation {
  material: HandoffMaterial;
  grant: Grant;
}

function evaluate(prior: Archive, doc: Grant, grantDigest: string): Evaluation {
  const report = prior.report;
  const zones = new Map< string, ZoneFinding>(
    report.zones.map(zone => [zone.pipe + "/" + zone.zone, zone]));

  const permissions = doc.permissions.map(item => permissionRow(item, doc.cutoff));
  const pending = permissions.filter(row => row.state !== "active");
  const active = doc.permissions.filter(item => permissionState(item, doc.cutoff) === "active");

  const fulfilled: FulfilledPermission[] = [];
  const gaps: HandoffGap[] = [];
  const blocks = new Map<string, Window[]>();

  for (const permission of active) {
    const key = permission.pipe + "/" + permission.zone;
    const zone = zones.get(key);
    const head = { permission: permission.id, pipe: permission.pipe, zone: permission.zone };
    if (!zone) {
      gaps.push({ ...head, from: permission.from, to: permission.to, reason: "unknown_zone" });
      continue;
    }
    if (permission.from < zone.from || permission.to > zone.to) {
      gaps.push({ ...head, from: permission.from, to: permission.to, reason: "outside_zone" });
      continue;
    }
    const list = blocks.get(key) ?? [];
    list.push({ from: permission.from, to: permission.to });
    blocks.set(key, list);

    const approved: ApprovedSpan[] = [];
    const missing: Array<Window & { state: string }> = [];
    for (const piece of zone.pieces) {
      const span = intersectWindows(permission, piece);
      if (!span) {
        continue;
      }
      if (piece.state === "covered" && piece.image && piece.measurement) {
        approved.push({ ...span, image: materialRef(piece.image),
          measurement: materialRef(piece.measurement) });
      } else {
        missing.push({ ...span, state: piece.state });
      }
    }
    if (approved.length) {
      fulfilled.push({ ...head, from: permission.from, to: permission.to, approved });
    }
    if (missing.length) {
      gaps.push({ ...head, from: permission.from, to: permission.to,
        reason: "coverage_gap", missing });
    }
  }

  // Every covered cross-material span not covered by an active grant is kept
  // for internal verification, including the parts of a licensed island that
  // fall outside the coordinator's small window.
  const internal: InternalRegion[] = [];
  for (const zone of report.zones) {
    const granted = mergeWindows(blocks.get(zone.pipe + "/" + zone.zone) ?? []);
    for (const piece of zone.pieces) {
      if (piece.state !== "covered" || !piece.image || !piece.measurement) {
        continue;
      }
      for (const span of subtractWindows(piece, granted)) {
        internal.push({ pipe: zone.pipe, zone: zone.zone, ...span,
          reason: "cross_material_unlicensed",
          measurement: materialRef(piece.measurement), image: materialRef(piece.image) });
      }
    }
  }
  internal.sort((a, b) => sorted(a.pipe, b.pipe) || sorted(a.zone, b.zone) ||
    a.from - b.from || a.to - b.to);

  const usedChannels = new Set<string>();
  for (const entry of fulfilled) {
    for (const span of entry.approved) {
      usedChannels.add(span.image.origin.channel);
      usedChannels.add(span.measurement.origin.channel);
    }
  }
  const stamps = report.stamps.filter(stamp => usedChannels.has(stamp.channel));

  const material: HandoffMaterial = {
    format: "survey-handoff/1",
    audit: prior.checksum,
    grantDigest,
    partner: doc.partner,
    ...(doc.coordinator === undefined ? {} : { coordinator: doc.coordinator }),
    at: doc.cutoff,
    fulfilled,
    gaps,
    internal,
    permissions,
    pending,
    stamps,
    released: fulfilled,
    public: fulfilled,
    internalRegions: internal,
    grants: permissions,
  };
  return { material, grant: doc };
}

export async function handoff(archiveFile: string, grantFile: string): Promise<HandoffMaterial> {
  const [prior, rawGrant] = await Promise.all([saved(archiveFile), read(grantFile)]);
  const doc = parseGrant(rawGrant);
  if (doc.audit !== prior.checksum) {
    throw new Error("viewing grant refers to another audit");
  }
  if (doc.cutoff < prior.report.cutoff) {
    throw new Error("viewing grant predates the archived audit");
  }
  return evaluate(prior, doc, digest(rawGrant)).material;
}

export async function issueHandoff(archiveFile: string, grantFile: string, destination: string) {
  const material = await handoff(archiveFile, grantFile);
  const envelope = { checksum: digest(material), handoff: material };
  await saveUnique(destination, envelope);
  return envelope;
}

export async function verifyHandoff(archiveFile: string, grantFile: string, envelopeFile: string) {
  const envelope = mapFields(await read(envelopeFile), ["checksum", "handoff"], "handoff archive");
  const body = mapFields(envelope.handoff, [
    "format", "audit", "grantDigest", "partner", "coordinator", "at", "fulfilled",
    "gaps", "internal", "permissions", "pending", "stamps", "released", "public",
    "internalRegions", "grants",
  ], "archived handoff");
  if (body.format !== "survey-handoff/1" || digest(body) !== envelope.checksum) {
    throw new Error("handoff content and checksum differ");
  }
  const rebuilt = await handoff(archiveFile, grantFile);
  if (digest(rebuilt) !== envelope.checksum) {
    throw new Error("handoff cannot be reproduced from the audit and grant");
  }
  return { verified: true, checksum: envelope.checksum,
    releasedPermissions: rebuilt.fulfilled.length, internalRegions: rebuilt.internal.length };
}

export interface PublicReadRequest {
  leg: string;
  item: string;
  from: number;
  to: number;
}

export function readRequest(raw: unknown): PublicReadRequest {
  const row = mapFields(raw, ["leg", "item", "from", "to"], "handoff read request");
  const from = integer(row.from, "read range start", 0);
  return { leg: label(row.leg, "leg"), item: label(row.item, "sample item"), from,
    to: integer(row.to, "read range end", from + 1) };
}

export type ReadDecision =
  | { allowed: true; permission: string; span: ApprovedSpan; ref: MaterialRef; channel: "image" | "measurement" }
  | { allowed: false; code: "replaced_sample" | "unauthorized_original"; reason: string };

interface ArchivedSample {
  leg: string;
  item: string;
  channel: "image" | "measurement";
  span: SourceRange;
}

function archivedSamples(report: Report): ArchivedSample[] {
  return report.sessions.flatMap(leg => leg.samples.map(sample => ({
    leg: sample.leg, item: sample.item, channel: sample.channel, span: sample.span,
  })));
}

/**
 * Authorize one read against the public handoff material. Pure on purpose: the
 * two attack classes get stable, distinct decisions without touching bytes.
 */
export function authorizePublicRead(
  material: HandoffMaterial,
  report: Report,
  request: PublicReadRequest,
): ReadDecision {
  const samples = archivedSamples(report);
  const sample = samples.find(row => row.leg === request.leg && row.item === request.item);
  if (!sample) {
    throw new HandoffError("sample_absent",
      "sample " + request.leg + "/" + request.item + " is absent from the archived survey");
  }
  const contained = (span: Window) => span.from <= request.from && request.to <= span.to;

  let covering: { permission: string; span: ApprovedSpan } | undefined;
  for (const entry of material.fulfilled) {
    for (const span of entry.approved) {
      if (contained(span)) {
        covering = { permission: entry.permission, span };
        break;
      }
    }
    if (covering) {
      break;
    }
  }

  if (covering) {
    const ref = covering.span[sample.channel];
    if (ref.leg === sample.leg && ref.item === sample.item) {
      return { allowed: true, permission: covering.permission, span: covering.span,
        ref, channel: sample.channel };
    }
    const attested = covering.span[sample.channel];
    if (sample.channel === "measurement") {
      return { allowed: false, code: "replaced_sample", reason:
        "the licensed span attests measurement " + attested.leg + "/" + attested.item +
        ", but the read presents another measurement " + sample.leg + "/" + sample.item };
    }
    return { allowed: false, code: "replaced_sample", reason:
      "the licensed span attests image " + attested.leg + "/" + attested.item +
      ", but the read presents another image " + sample.leg + "/" + sample.item };
  }

  const attestedAnywhere = material.fulfilled.some(entry =>
    entry.approved.some(span =>
      span.measurement.leg === sample.leg && span.measurement.item === sample.item ||
      span.image.leg === sample.leg && span.image.item === sample.item));
  const scope = attestedAnywhere
    ? "the requested mileage window is outside the permission range bound to that material"
    : "the requested original is not referenced by any released permission span";
  return { allowed: false, code: "unauthorized_original",
    reason: "jump to an unauthorized original is rejected: " + scope };
}

export interface PublicReadResult {
  format: "survey-handoff-read/1";
  audit: string;
  partner: string;
  permission: string;
  request: PublicReadRequest;
  decision: "authorized";
  channel: "image" | "measurement";
  sample: ArchivedSample;
  segment: Window;
  originalBase64: string;
}

async function loadEnvelope(handoffFile: string): Promise<{ checksum: string; material: HandoffMaterial }> {
  const raw = await read(handoffFile);
  const envelope = mapFields(raw, ["checksum", "handoff", "material", "result"], "handoff archive");
  const material = (envelope.handoff ?? envelope.material ?? envelope.result) as HandoffMaterial;
  if (!material || typeof material !== "object" || material.format !== "survey-handoff/1") {
    throw new Error("handoff archive does not contain a survey-handoff/1 material");
  }
  if (digest(material) !== envelope.checksum) {
    throw new Error("handoff content and checksum differ");
  }
  return { checksum: String(envelope.checksum), material };
}

/**
 * Material-only authorization for the partner side: the issued handoff package
 * already carries every attested reference and its channel stamp, so no
 * internal archive is needed to decide whether a read is inside the license.
 */
export function authorizeHandoffRead(
  material: HandoffMaterial,
  requestInput: PublicReadRequest,
): ReadDecision {
  const request = readRequest(requestInput);
  const contained = (span: Window) => span.from <= request.from && request.to <= span.to;
  const matches = (ref: MaterialRef) => ref.leg === request.leg && ref.item === request.item;

  let covering: { permission: string; span: ApprovedSpan } | undefined;
  for (const entry of material.fulfilled) {
    for (const span of entry.approved) {
      if (contained(span)) {
        covering = { permission: entry.permission, span };
        break;
      }
    }
    if (covering) {
      break;
    }
  }

  if (covering) {
    if (matches(covering.span.measurement)) {
      return { allowed: true, permission: covering.permission, span: covering.span,
        ref: covering.span.measurement, channel: "measurement" };
    }
    if (matches(covering.span.image)) {
      return { allowed: true, permission: covering.permission, span: covering.span,
        ref: covering.span.image, channel: "image" };
    }
    return { allowed: false, code: "replaced_sample", reason:
      "the licensed span attests " + covering.span.measurement.leg + "/" +
      covering.span.measurement.item + " (measurement) and " +
      covering.span.image.leg + "/" + covering.span.image.item + " (image), " +
      "but the read presents another sample " + request.leg + "/" + request.item };
  }

  const attestedAnywhere = material.fulfilled.some(entry =>
    entry.approved.some(span => matches(span.measurement) || matches(span.image)));
  const scope = attestedAnywhere
    ? "the requested mileage window is outside the permission range bound to that material"
    : "the requested original is not referenced by any released permission span";
  return { allowed: false, code: "unauthorized_original",
    reason: "jump to an unauthorized original is rejected: " + scope };
}

export interface PackageReadResult {
  format: "survey-handoff-read/1";
  handoff: string;
  partner: string;
  permission: string;
  request: PublicReadRequest;
  decision: "authorized";
  channel: "image" | "measurement";
  ref: MaterialRef;
  segment: Window;
  originalBase64: string;
}

/**
 * Partner-facing readback: verify the issued handoff envelope, authorize the
 * request against its released spans only, and replay the attested source
 * bytes through the inventory hash check. The internal archive is not used.
 */
export async function readHandoffPackage(
  handoffFile: string,
  sourcesFile: string,
  requestInput: PublicReadRequest,
): Promise<PackageReadResult> {
  const request = readRequest(requestInput);
  const { checksum, material } = await loadEnvelope(handoffFile);
  const decision = authorizeHandoffRead(material, request);
  if (!decision.allowed) {
    throw new HandoffError(decision.code, decision.reason);
  }
  const stamp = material.stamps.find(row => row.channel === decision.ref.origin.channel);
  if (!stamp) {
    throw new Error("released material has no stamped channel");
  }
  const originalBase64 = await original(sourcesFile, stamp, decision.ref.origin);
  return { format: "survey-handoff-read/1", handoff: checksum, partner: material.partner,
    permission: decision.permission, request, decision: "authorized", channel: decision.channel,
    ref: decision.ref, segment: { from: decision.span.from, to: decision.span.to }, originalBase64 };
}

/**
 * Strong server-side readback with an issued envelope: reproduce the handoff
 * from the signed archive and the grant first, then authorize against the
 * archived samples. This is the coordinator-replay route.
 */
export async function readScopedEvidence(
  archiveFile: string,
  grantFile: string,
  handoffFile: string,
  sourcesFile: string,
  requestInput: PublicReadRequest,
): Promise<PublicReadResult> {
  const request = readRequest(requestInput);
  const prior = await saved(archiveFile);
  const [envelope, material] = await Promise.all([
    loadEnvelope(handoffFile),
    handoff(archiveFile, grantFile),
  ]);
  if (digest(material) !== envelope.checksum) {
    throw new HandoffError("handoff_tampered",
      "the issued handoff does not reproduce from the archive and grant");
  }
  const decision = authorizePublicRead(material, prior.report, request);
  if (!decision.allowed) {
    throw new HandoffError(decision.code, decision.reason);
  }
  const stamp = prior.report.stamps.find(row => row.channel === decision.ref.origin.channel);
  if (!stamp) {
    throw new Error("released material has no stamped channel");
  }
  const originalBase64 = await original(sourcesFile, stamp, decision.ref.origin);
  const sample = archivedSamples(prior.report)
    .find(row => row.leg === request.leg && row.item === request.item)!;
  return { format: "survey-handoff-read/1", audit: prior.checksum, partner: material.partner,
    permission: decision.permission, request, decision: "authorized", channel: decision.channel,
    sample, segment: { from: decision.span.from, to: decision.span.to }, originalBase64 };
}

/**
 * Envelope-less scoped readback: recompute the handoff intersection directly
 * from the signed archive and the grant, then enforce the same scope rules.
 * This matches the `evidence(archive, sources, leg, item)` style of the rest of
 * the desk.
 */
export async function readGrantEvidence(
  archiveFile: string,
  grantFile: string,
  sourcesFile: string,
  requestInput: PublicReadRequest,
): Promise<PublicReadResult> {
  const request = readRequest(requestInput);
  const [prior, material] = await Promise.all([saved(archiveFile), handoff(archiveFile, grantFile)]);
  const decision = authorizePublicRead(material, prior.report, request);
  if (!decision.allowed) {
    throw new HandoffError(decision.code, decision.reason);
  }
  const stamp = prior.report.stamps.find(row => row.channel === decision.ref.origin.channel);
  if (!stamp) {
    throw new Error("released material has no stamped channel");
  }
  const originalBase64 = await original(sourcesFile, stamp, decision.ref.origin);
  const sample = archivedSamples(prior.report)
    .find(row => row.leg === request.leg && row.item === request.item)!;
  return { format: "survey-handoff-read/1", audit: prior.checksum, partner: material.partner,
    permission: decision.permission, request, decision: "authorized", channel: decision.channel,
    sample, segment: { from: decision.span.from, to: decision.span.to }, originalBase64 };
}

function asRequest(leg: unknown, item: unknown, from: unknown, to: unknown): PublicReadRequest {
  return readRequest({
    leg, item,
    from: typeof from === "string" ? Number(from) : from,
    to: typeof to === "string" ? Number(to) : to,
  });
}

export function handoffEvidence(
  archiveFile: string,
  grantFile: string,
  handoffFile: string,
  sourcesFile: string,
  request: PublicReadRequest,
): Promise<PublicReadResult>;
export function handoffEvidence(
  archiveFile: string,
  grantFile: string,
  sourcesFile: string,
  request: PublicReadRequest,
): Promise<PublicReadResult>;
export function handoffEvidence(
  archiveFile: string,
  grantFile: string,
  sourcesFile: string,
  leg: string,
  item: string,
  from: number,
  to: number,
): Promise<PublicReadResult>;
export function handoffEvidence(
  archiveFile: string,
  grantFile: string,
  handoffFile: string,
  sourcesFile: string,
  leg: string,
  item: string,
  from: number,
  to: number,
): Promise<PublicReadResult>;
export function handoffEvidence(
  handoffFile: string,
  sourcesFile: string,
  request: PublicReadRequest,
): Promise<PackageReadResult>;
export function handoffEvidence(
  handoffFile: string,
  sourcesFile: string,
  leg: string,
  item: string,
  from: number,
  to: number,
): Promise<PackageReadResult>;
export function handoffEvidence(...args: unknown[]): Promise<PublicReadResult | PackageReadResult> {
  const isRequestObject = (value: unknown): value is PublicReadRequest =>
    !!value && typeof value === "object" && !Array.isArray(value) &&
    ["leg", "item", "from", "to"].every(key => key in (value as Record<string, unknown>));
  if (args.length === 5 && isRequestObject(args[4])) {
    return readScopedEvidence(args[0] as string, args[1] as string, args[2] as string,
      args[3] as string, args[4]);
  }
  if (args.length === 4 && isRequestObject(args[3])) {
    return readGrantEvidence(args[0] as string, args[1] as string, args[2] as string, args[3]);
  }
  if (args.length === 7 && typeof args[3] === "string" && typeof args[4] === "string") {
    return readGrantEvidence(args[0] as string, args[1] as string, args[2] as string,
      asRequest(args[3], args[4], args[5], args[6]));
  }
  if (args.length === 8 && typeof args[4] === "string" && typeof args[5] === "string") {
    return readScopedEvidence(args[0] as string, args[1] as string, args[2] as string,
      args[3] as string, asRequest(args[4], args[5], args[6], args[7]));
  }
  if (args.length === 3 && isRequestObject(args[2])) {
    return readHandoffPackage(args[0] as string, args[1] as string, args[2]);
  }
  if (args.length === 6 && typeof args[2] === "string" && typeof args[3] === "string") {
    return readHandoffPackage(args[0] as string, args[1] as string,
      asRequest(args[2], args[3], args[4], args[5]));
  }
  throw new Error("unsupported handoff evidence arguments");
}

/**
 * Internal review packet: for every cross-material region withheld from the
 * partner, return the original measurement bytes and the independent image
 * bytes so the internal reviewer can inspect the real anomaly directly.
 * This route is internal-only and is not bounded by partner grants.
 */
export interface InternalReviewRegion extends InternalRegion {
  measurementOriginalBase64: string;
  imageOriginalBase64: string;
}
export interface InternalReview {
  format: "survey-internal-review/1";
  audit: string;
  grantDigest: string;
  partner: string;
  at: number;
  regions: InternalReviewRegion[];
}

export async function internalReview(
  archiveFile: string,
  grantFile: string,
  sourcesFile: string,
): Promise<InternalReview> {
  const [prior, material] = await Promise.all([saved(archiveFile), handoff(archiveFile, grantFile)]);
  const stamps = new Map<string, StreamStamp>(
    prior.report.stamps.map(stamp => [stamp.channel, stamp]));
  const regions: InternalReviewRegion[] = [];
  for (const region of material.internal) {
    const readRef = async (ref: MaterialRef) => {
      const stamp = stamps.get(ref.origin.channel);
      if (!stamp) {
        throw new Error("internal region references an unstamped channel");
      }
      return original(sourcesFile, stamp, ref.origin);
    };
    const [measurementOriginalBase64, imageOriginalBase64] = await Promise.all([
      readRef(region.measurement), readRef(region.image),
    ]);
    regions.push({ ...region, measurementOriginalBase64, imageOriginalBase64 });
  }
  return { format: "survey-internal-review/1", audit: material.audit,
    grantDigest: material.grantDigest, partner: material.partner, at: material.at, regions };
}

// Naming aliases for the same public capability.
export const release = handoff;
export const buildHandoff = handoff;
export const prepareHandoff = handoff;
export const evaluateHandoff = handoff;
export const issueRelease = issueHandoff;
export const issueGrant = issueHandoff;
export const saveHandoff = issueHandoff;
export const verifyRelease = verifyHandoff;
export const verifyGrant = verifyHandoff;
export const readHandoff = handoffEvidence;
export const publicEvidence = handoffEvidence;
export const handoffRead = handoffEvidence;
export const readPublicPackage = readHandoffPackage;
export const publicHandoffRead = readHandoffPackage;
export const readPackage = readHandoffPackage;
export const reviewInternal = internalReview;
