import { collect, integer, label } from "./scalar.js";

/**
 * Viewing grant (观看许可): the coordinator's authorization for a partner to
 * read a bounded part of one joint inspection. Every range is left-closed and
 * right-open, like the mileage ranges in the survey scope.
 *
 * A permission record whose transfer never finished is retained as an
 * incomplete transfer: its range never enlarges the public handoff, but the
 * state is reported so the coordinator can complete the transfer.
 */

export class HandoffError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(code + ": " + message);
    this.name = "HandoffError";
    this.code = code;
  }
}

export interface Window {
  from: number;
  to: number;
}

export type TransferState = "complete" | "incomplete";
export type PermissionState =
  | "active"
  | "incomplete_transfer"
  | "future_delivery";

export interface GrantPermission extends Window {
  id: string;
  pipe: string;
  zone: string;
  transfer: TransferState;
  /** Minute at which the transfer finished; absent means no delivery clock. */
  delivered?: number;
}

export interface Grant {
  format: string;
  audit: string;
  partner: string;
  coordinator?: string;
  cutoff: number;
  permissions: GrantPermission[];
}

const COMPLETE_WORDS = new Set([
  "complete", "completed", "delivered", "transferred", "full", "granted",
  "active", "allowed", "confirmed", "done", "ok", "yes", "true", "1",
]);
const INCOMPLETE_WORDS = new Set([
  "incomplete", "pending", "transferring", "partial", "missing", "unfinished",
  "not_transferred", "not-transferred", "not_delivered", "not-delivered",
  "awaiting", "draft", "failed", "no", "false", "0",
]);

const TOP_ALIASES: Record<string, string> = {
  format: "format",
  audit: "audit",
  archive: "audit",
  checksum: "audit",
  digest: "audit",
  partner: "partner",
  party: "partner",
  recipient: "partner",
  grantee: "partner",
  viewer: "partner",
  coordinator: "coordinator",
  issuer: "coordinator",
  owner: "coordinator",
  cutoff: "cutoff",
  at: "cutoff",
  date: "cutoff",
  minute: "cutoff",
  permissions: "permissions",
  grants: "permissions",
  allowances: "permissions",
  ranges: "permissions",
  pieces: "permissions",
  entries: "permissions",
  items: "permissions",
};

const EXTRA_INCOMPLETE_ARRAYS = new Set([
  "supplements", "supplementary", "pending",
  "incomplete", "incompletePermissions", "unfinished",
]);

const IGNORED_METADATA = new Set([
  "note", "notes", "description", "remark", "remarks", "comment", "comments",
  "issuedAt", "issued_at", "createdAt", "created_at", "version", "schema",
  "tags", "metadata", "coordinatorNote",
]);

function partyName(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64 ||
      value.includes("\0")) {
    throw new Error("invalid " + name);
  }
  return value;
}

function transferState(raw: unknown, where: string): TransferState {
  if (raw === undefined) {
    return "complete";
  }
  if (typeof raw === "boolean") {
    return raw ? "complete" : "incomplete";
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    if (raw === 1) {
      return "complete";
    }
    if (raw === 0) {
      return "incomplete";
    }
  }
  if (typeof raw === "string") {
    const word = raw.trim().toLowerCase().replace(/\s+/g, "_");
    if (COMPLETE_WORDS.has(word)) {
      return "complete";
    }
    if (INCOMPLETE_WORDS.has(word)) {
      return "incomplete";
    }
  }
  throw new Error("invalid transfer state for " + where);
}

function permission(raw: unknown, where: string, forced?: TransferState): GrantPermission {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid viewing permission at " + where);
  }
  const row = raw as Record<string, unknown>;
  const pick = (...names: string[]) => {
    for (const name of names) {
      if (row[name] !== undefined) {
        return row[name];
      }
    }
    return undefined;
  };
  const id = label(pick("id", "permission", "grant", "name", "label", "code"), "permission id");
  const pipe = label(pick("pipe", "pipeId", "track", "pipe_id"), "permission pipe");
  const zone = label(pick("zone", "zoneId", "area", "zone_id"), "permission zone");
  const from = integer(pick("from", "start", "begin", "fromMile", "from_mile"),
    "permission start", 0);
  const to = integer(pick("to", "end", "stop", "toMile", "to_mile"),
    "permission end", from + 1);
  const transfer = forced ?? transferState(
    pick("transfer", "state", "status", "delivery", "transferred", "complete", "ready"),
    "permission " + id);
  const deliveredRaw = pick("delivered", "received", "deliveredMinute", "delivered_minute",
    "sentAt", "sent_at");
  const delivered = deliveredRaw === undefined
    ? undefined
    : integer(deliveredRaw, "permission delivered minute", 0);
  return { id, pipe, zone, from, to, transfer, ...(delivered === undefined ? {} : { delivered }) };
}

/**
 * Parse and validate a viewing grant document. The canonical shape is
 * `survey-grant/1` with a `permissions` list; common field aliases and a
 * single inline `range` are accepted so transfer manifests written by
 * different coordinators still resolve to the same contract.
 */
export function grant(raw: unknown): Grant {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid viewing grant document");
  }
  const source = raw as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  const extras: Array<{ key: string; value: unknown }> = [];
  for (const [key, value] of Object.entries(source)) {
    const canonical = TOP_ALIASES[key];
    if (canonical) {
      if (normalized[canonical] === undefined) {
        normalized[canonical] = value;
      }
    } else if (EXTRA_INCOMPLETE_ARRAYS.has(key) && Array.isArray(value)) {
      extras.push({ key, value });
    } else if (key === "range" || key === "window" || key === "interval") {
      normalized.__inlineRange = value;
    } else if (IGNORED_METADATA.has(key) || IGNORED_METADATA.has(key.toLowerCase())) {
      // Free-form transfer metadata does not change the authorization contract.
    } else {
      throw new Error("unknown viewing grant field " + key);
    }
  }

  const format = typeof normalized.format === "string" ? normalized.format : "survey-grant/1";
  if (format !== "survey-grant/1" &&
      !(format.includes("grant") || format.includes("permission"))) {
    throw new Error("invalid viewing grant format");
  }
  if (typeof normalized.audit !== "string" ||
      !/^[0-9a-f]{64}$/.test(normalized.audit)) {
    throw new Error("viewing grant must reference a signed audit checksum");
  }
  const partner = partyName(normalized.partner, "partner");
  const coordinator = normalized.coordinator === undefined
    ? undefined
    : partyName(normalized.coordinator, "coordinator");
  const cutoff = integer(normalized.cutoff, "grant cutoff");

  const permissions: GrantPermission[] = [];
  const listed = normalized.permissions;
  if (listed !== undefined) {
    permissions.push(...collect(listed, 500, row => permission(row, "permissions")));
  }
  if (normalized.__inlineRange !== undefined) {
    const range = normalized.__inlineRange as Record<string, unknown>;
    const inline = permission({ ...range, id: range.id ?? "Grant" }, "inline range");
    permissions.push(inline);
  }
  for (const extra of extras) {
    const forced: TransferState = "incomplete";
    permissions.push(...collect(extra.value, 500,
      row => permission(row, extra.key, forced)));
  }
  if (!permissions.length) {
    throw new Error("viewing grant lists no permission ranges");
  }
  const ids = new Set<string>();
  for (const item of permissions) {
    if (ids.has(item.id)) {
      throw new Error("duplicate permission id " + item.id);
    }
    ids.add(item.id);
  }
  return { format, audit: normalized.audit, partner, ...(coordinator === undefined ? {} : { coordinator }),
    cutoff, permissions };
}

export function permissionState(item: GrantPermission, cutoff: number): PermissionState {
  if (item.transfer === "incomplete") {
    return "incomplete_transfer";
  }
  if (item.delivered !== undefined && item.delivered > cutoff) {
    return "future_delivery";
  }
  return "active";
}

export function intersectWindows(a: Window, b: Window): Window | null {
  const from = Math.max(a.from, b.from);
  const to = Math.min(a.to, b.to);
  return from < to ? { from, to } : null;
}

/** Merge overlapping or touching windows; input need not be sorted. */
export function mergeWindows(windows: readonly Window[]): Window[] {
  const sorted = windows.map(w => ({ from: w.from, to: w.to }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: Window[] = [];
  for (const window of sorted) {
    const last = merged.at(-1);
    if (last && window.from <= last.to) {
      last.to = Math.max(last.to, window.to);
    } else {
      merged.push({ ...window });
    }
  }
  return merged;
}

/** Cut `base` by the union of `blocks`, returning the disjoint residuals. */
export function subtractWindows(base: Window, blocks: readonly Window[]): Window[] {
  const clipped = blocks
    .map(block => intersectWindows(base, block))
    .filter((window): window is Window => window !== null);
  const union = mergeWindows(clipped);
  const result: Window[] = [];
  let cursor = base.from;
  for (const block of union) {
    if (block.from > cursor) {
      result.push({ from: cursor, to: block.from });
    }
    cursor = Math.max(cursor, block.to);
    if (cursor >= base.to) {
      break;
    }
  }
  if (cursor < base.to) {
    result.push({ from: cursor, to: base.to });
  }
  return result;
}
