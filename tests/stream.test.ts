import assert from "node:assert/strict";
import { test } from "node:test";
import { Delimited, record, type RowEvent } from "../src/intake/delimited.js";
import { Intake } from "../src/intake/sample.js";
import { sampling } from "./fixtures.js";

function parse(parts: Uint8Array[]) {
  const result: RowEvent[] = [];
  const parser = new Delimited("Console", row => result.push(row));
  for (const part of parts) {
    parser.push(part);
  }
  parser.end();
  return result;
}

test("quote, CRLF, separators and UTF-8 survive every byte split", () => {
  const rows = [
    ["A", "plain", 'Inside "a quote";\r\n带有𠀀', ""],
    ["B", "别行", "tail"],
  ];
  const chunks = rows.map(record);
  const bytes = Buffer.concat(chunks);
  const expected = [
    { span: { channel: "Console", start: 0, end: chunks[0].length }, cells: rows[0] },
    { span: { channel: "Console", start: chunks[0].length, end: bytes.length }, cells: rows[1] },
  ];
  for (let cut = 0; cut <= bytes.length; cut++) {
    assert.deepEqual(parse([bytes.subarray(0, cut), bytes.subarray(cut)]), expected);
  }
  assert.deepEqual(parse([...bytes].map(byte => Buffer.from([byte]))), expected);
});

test("illegal quote and invalid UTF-8 keep boundary identity and do not affect following good data", () => {
  const bad = [
    Buffer.from('one;a"b\r\n'),
    Buffer.from('one;"a"tail\r\n'),
    Buffer.from([115, 59, 255, 10]),
    Buffer.from("one;bare\rcr\n"),
  ];
  const good = record(["next", "值"]);
  const outcomes = parse([...bad, good]);
  assert.deepEqual(outcomes.map(row => "error" in row ? row.error : row.cells), [
    "quote", "quote", "utf8", "quote", ["next", "值"],
  ]);
  const expected = bad.map(row => row.length).reduce<number[]>((positions, size) =>
    [...positions, positions.at(-1)! + size], [0]);
  assert.deepEqual(outcomes.slice(0, -1).map(row => row.span.end), expected.slice(1));
  assert.equal(outcomes.at(-1)!.span.start, expected.at(-1));
});

test("bounded overflow in quoted records consumes through the actual delimiter", () => {
  const giant = Buffer.from('"' + "x".repeat(17 * 1024) + '\nparagraph";e\r\n');
  const other = record(["fine", "ok"]);
  for (const width of [1, 7, 61, 10001]) {
    const joined = Buffer.concat([giant, other]);
    const parts = [];
    for (let i = 0; i < joined.length; i += width) {
      parts.push(joined.subarray(i, i + width));
    }
    assert.deepEqual(parse(parts), [
      { error: "oversize", span: { channel: "Console", start: 0, end: giant.length } },
      { cells: ["fine", "ok"], span: { channel: "Console", start: giant.length, end: joined.length } },
    ]);
  }
});

test("missing last delimiter and a dangling doubled quote stay in the tail", () => {
  const complete = Buffer.from("start;value\n");
  const tail = Buffer.from('start;"value""');
  const out = parse([complete, tail]);
  assert.equal(out.length, 2);
  assert.deepEqual(out.at(-1), { error: "tail", span: {
    channel: "Console", start: complete.length, end: complete.length + tail.length,
  } });
});

test("semantic layout rejects numerals with junk and keeps separate lexical errors", () => {
  const collector = new Intake();
  const parser = new Delimited("Probe", item => collector.read(item));
  const first = sampling({ leg: "First", device: "Scout", pipe: "PipeA", from: 0, to: 100 });
  const bad = [record(["S", "First", "02", "10", "12", "image", "X", "0", "7", "usable", "bad number"]),
    record(["S", "First", "2", "13", "12", "image", "X", "0", "7", "usable", "late capture"]),
    Buffer.from('S;"end")\n')];
  for (const part of [first.begin, ...bad, first.measure, first.image, first.end]) {
    parser.push(part);
  }
  parser.end();
  const faults = collector.issues();
  assert.deepEqual(collector.events().map(row => row.type), ["begin", "sample", "sample", "end"]);
  assert.deepEqual(faults.map(row => row.reason), ["invalid numeric field sequence", "invalid received minute", "format:quote"]);
  assert.equal(collector.events()[1].span.start, first.begin.length + bad.reduce((sum, part) => sum + part.length, 0));
});

test("empty physical rows are separators but empty columns are preserved", () => {
  const bytes = Buffer.from('\n;\n"";""\r\n');
  assert.deepEqual(parse([bytes]), [
    { cells: ["", ""], span: { channel: "Console", start: 1, end: 3 } },
    { cells: ["", ""], span: { channel: "Console", start: 3, end: bytes.length } },
  ]);
});

test("an ended decoder cannot return to row intake", () => {
  const values: RowEvent[] = [];
  const parser = new Delimited("Console", value => values.push(value));
  parser.push(Buffer.from("open;data"));
  parser.end();
  parser.end();
  assert.equal(values.length, 1);
  assert.throws(() => parser.push(Buffer.from("\n")), /already closed/);
});
