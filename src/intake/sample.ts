import { digit, label, sorted } from "../contracts/scalar.js";
import type { RowEvent, SourceRange } from "./delimited.js";

type Channel = "image" | "measurement";
type Outcome = "usable" | "obscured";
type Common = {
  leg: string;
  sequence: number;
  time: number;
  received: number;
  span: SourceRange;
};

export type SampleEvent = Common & (
  | { type: "begin"; device: string; pipe: string }
  | { type: "sample"; channel: Channel; item: string; from: number; to: number; outcome: Outcome; note: string }
  | { type: "end"; disposition: "complete" | "partial" }
);

export interface IntakeIssue {
  span: SourceRange;
  reason: string;
}

function parse(row: Extract<RowEvent, { cells: unknown }>): SampleEvent {
  const [type, leg, sequence, minute, delivered, ...tail] = row.cells;
  const time = digit(minute, "captured minute");
  const data = { leg: label(leg, "survey leg"), sequence: digit(sequence, "sequence", 1),
    time, received: digit(delivered, "received minute", time), span: row.span };
  if (type === "B" && tail.length === 2 && data.sequence === 1) {
    return { ...data, type: "begin", device: label(tail[0], "device"), pipe: label(tail[1], "pipe") };
  }
  if (type === "S" && tail.length === 6) {
    const [channel, item, start, stop, outcome, note] = tail;
    if ((channel !== "image" && channel !== "measurement") ||
        (outcome !== "usable" && outcome !== "obscured")) {
      throw new Error("invalid sample channel or outcome");
    }
    if (Buffer.byteLength(note) > 1800 || note.includes("\0")) {
      throw new Error("invalid sample annotation");
    }
    const from = digit(start, "distance start");
    return { ...data, type: "sample", channel, item: label(item, "sample identifier"),
      from, to: digit(stop, "distance end", from + 1), outcome, note };
  }
  if (type === "E" && tail.length === 1 && (tail[0] === "complete" || tail[0] === "partial")) {
    return { ...data, type: "end", disposition: tail[0] };
  }
  throw new Error("unexpected record layout");
}

export class Intake {
  private readonly sampleEvents: SampleEvent[] = [];
  private readonly rejected: IntakeIssue[] = [];

  read(row: RowEvent) {
    if ("error" in row) {
      this.rejected.push({ span: row.span, reason: "format:" + row.error });
      return;
    }
    try {
      this.sampleEvents.push(parse(row));
    } catch (error) {
      this.rejected.push({ span: row.span, reason: error instanceof Error ? error.message : "invalid sample" });
    }
  }

  events() {
    return this.sampleEvents.slice();
  }

  issues() {
    return this.rejected.slice().sort((a, b) =>
      sorted(a.span.channel, b.span.channel) || a.span.start - b.span.start);
  }
}
