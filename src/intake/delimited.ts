export interface SourceRange {
  channel: string;
  start: number;
  end: number;
}

export type RowEvent = {
  span: SourceRange;
} & ({ cells: string[] } | { error: "quote" | "utf8" | "oversize" | "tail" });

type State = "empty" | "plain" | "quoted" | "closing" | "cr";
const maxField = 12 * 1024;
const maxColumns = 24;
const maxRecord = 32 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Records end at LF or CRLF outside quotes. A semicolon separates fields.
 * Inside quotes a doubled quote represents a literal quote, and LF/CR are data.
 * Syntax faults discard through the nearest unquoted record boundary.
 */
export class Delimited {
  private readonly raw = Buffer.allocUnsafe(maxField);
  private cells: string[] = [];
  private length = 0;
  private offset = 0;
  private start = 0;
  private state: State = "empty";
  private fault?: Extract<RowEvent, { error: unknown }>["error"];
  private closed = false;

  constructor(private readonly channel: string, private readonly emit: (event: RowEvent) => void) {}

  push(chunk: Uint8Array) {
    if (this.closed) {
      throw new Error("sampling stream is already closed");
    }
    for (const byte of chunk) {
      this.offset++;
      if (this.offset - this.start > maxRecord) {
        this.fault ??= "oversize";
      }
      this.read(byte);
    }
  }

  end() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.offset !== this.start) {
      this.emit({ span: this.span(), error: this.fault ?? "tail" });
    }
  }

  private read(byte: number) {
    if (this.state === "quoted") {
      if (byte === 34) {
        this.state = "closing";
      } else {
        this.append(byte);
      }
      return;
    }
    if (this.state === "closing" && byte === 34) {
      this.append(byte);
      this.state = "quoted";
      return;
    }
    if (byte === 10) {
      this.boundary();
      return;
    }
    if (this.state === "cr") {
      this.fault ??= "quote";
      this.state = "plain";
      return;
    }
    if (byte === 13) {
      this.state = "cr";
      return;
    }
    if (byte === 59) {
      this.finishCell();
      this.state = "empty";
      return;
    }
    if (byte === 34 && this.state === "empty") {
      this.state = "quoted";
      return;
    }
    if (byte === 34 || this.state === "closing") {
      this.fault ??= "quote";
    } else {
      this.append(byte);
    }
    this.state = "plain";
  }

  private append(byte: number) {
    if (this.fault) {
      return;
    }
    if (this.length < maxField) {
      this.raw[this.length++] = byte;
    } else {
      this.fault = "oversize";
    }
  }

  private finishCell() {
    if (!this.fault) {
      if (this.cells.length === maxColumns) {
        this.fault = "oversize";
      } else {
        try {
          this.cells.push(decoder.decode(this.raw.subarray(0, this.length)));
        } catch {
          this.fault = "utf8";
        }
      }
    }
    this.length = 0;
  }

  private span() {
    return { channel: this.channel, start: this.start, end: this.offset };
  }

  private boundary() {
    this.finishCell();
    const span = this.span();
    if (this.fault) {
      this.emit({ span, error: this.fault });
    } else if (this.cells.length > 1 || this.cells[0] !== "") {
      this.emit({ span, cells: this.cells });
    }
    this.start = this.offset;
    this.state = "empty";
    this.cells = [];
    this.fault = undefined;
  }
}

export function quote(value: string): string {
  return /[;"\n\r]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
}

export function record(cells: string[]): Buffer {
  return Buffer.from(cells.map(quote).join(";") + "\r\n");
}
