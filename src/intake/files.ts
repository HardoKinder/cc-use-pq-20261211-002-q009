import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { byKey, checksum, collect, integer, label, mapFields, sorted } from "../contracts/scalar.js";
import { Delimited, type SourceRange } from "./delimited.js";
import { Intake, type IntakeIssue, type SampleEvent } from "./sample.js";

export type StreamStamp = {
  channel: string;
  bytes: number;
  hash: string;
};
interface Source {
  channel: string;
  file: string;
}

const inputLimit = 8 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

async function load(location: string, maximum: number, consume: (chunk: Buffer) => void, width: number) {
  const file = await open(location, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maximum)) {
      throw new Error("input must be a regular file within its size limit");
    }
    const digest = createHash("sha256");
    const buffer = Buffer.alloc(width);
    let count = 0;
    for (;;) {
      const remain = Number(before.size) - count;
      if (remain === 0) {
        break;
      }
      const { bytesRead } = await file.read(buffer, 0, Math.min(remain, buffer.length), count);
      if (bytesRead === 0) {
        throw new Error("input shortened during read");
      }
      const part = buffer.subarray(0, bytesRead);
      digest.update(part);
      consume(part);
      count += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error("input changed during read");
    }
    return { bytes: count, hash: digest.digest("hex") };
  } finally {
    await file.close();
  }
}

async function whole(file: string, limit = inputLimit) {
  const parts: Buffer[] = [];
  await load(file, limit, bytes => parts.push(Buffer.from(bytes)), 65536);
  return Buffer.concat(parts);
}

export async function read(file: string): Promise<unknown> {
  return JSON.parse(utf8.decode(await whole(file)));
}

async function within(directory: string, file: string) {
  if (isAbsolute(file)) {
    throw new Error("source must use an inventory-relative path");
  }
  const found = await realpath(resolve(directory, file));
  const back = relative(directory, found);
  if (!back || back === ".." || back.startsWith(".." + sep) || isAbsolute(back)) {
    throw new Error("source escaped the inventory");
  }
  return found;
}

async function inventory(file: string) {
  const settings = mapFields(await read(file), ["sources"], "channel inventory");
  const records: Source[] = collect(settings.sources, 100, raw => {
    const row = mapFields(raw, ["channel", "file"], "source");
    if (typeof row.file !== "string" || row.file.length > 500 || row.file.includes("\0")) {
      throw new Error("invalid source filename");
    }
    return { channel: label(row.channel, "channel"), file: row.file };
  });
  const directory = await realpath(dirname(file));
  byKey(records, item => item.channel);
  return { directory, records: records.sort((a, b) => sorted(a.channel, b.channel)) };
}

export async function receive(file: string, width: number) {
  integer(width, "read width", 1, 65536);
  const { directory, records } = await inventory(file);
  const stamps: StreamStamp[] = [];
  const events: SampleEvent[] = [];
  const issues: IntakeIssue[] = [];
  const uniqueFiles = new Set<string>();
  for (const item of records) {
    const name = await within(directory, item.file);
    if (uniqueFiles.has(name)) {
      throw new Error("same data file is named twice");
    }
    uniqueFiles.add(name);
    const intake = new Intake();
    const parser = new Delimited(item.channel, event => intake.read(event));
    const stamp = await load(name, inputLimit, bytes => parser.push(bytes), width);
    parser.end();
    stamps.push({ channel: item.channel, ...stamp });
    events.push(...intake.events());
    issues.push(...intake.issues());
    if (events.length > 100_000) {
      throw new Error("too many events for an offline report");
    }
  }
  return { stamps, events, issues };
}

export async function original(file: string, stamp: StreamStamp, range: SourceRange) {
  if (range.channel !== stamp.channel || !Number.isInteger(range.start) || !Number.isInteger(range.end) ||
      range.start < 0 || range.end <= range.start || range.end > stamp.bytes) {
    throw new Error("invalid byte range in archive");
  }
  const { directory, records } = await inventory(file);
  const source = records.find(value => value.channel === range.channel);
  if (!source) {
    throw new Error("archive channel not in supplied inventory");
  }
  const bytes = await whole(await within(directory, source.file));
  if (bytes.length !== stamp.bytes || checksum(bytes) !== stamp.hash) {
    throw new Error("the channel no longer matches the archived bytes");
  }
  return bytes.subarray(range.start, range.end).toString("base64");
}
