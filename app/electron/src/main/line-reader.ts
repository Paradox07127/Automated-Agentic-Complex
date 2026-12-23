/** Splits another process's bytes into lines of at most `max` bytes without the newline. A longer one is dropped up to its
 *  newline and told to `tooLong`. */
export class LineReader {
  private readonly max: number;
  private readonly line: (text: string) => void;
  private readonly tooLong: () => void;
  private parts: Buffer[] = [];
  private length = 0;
  private dropping = false;

  constructor(max: number, line: (text: string) => void, tooLong: () => void = () => {}) {
    this.max = max;
    this.line = line;
    this.tooLong = tooLong;
  }

  push(data: Buffer): void {
    for (let start = 0; ;) {
      const newline = data.indexOf(0x0a, start), part = data.subarray(start, newline < 0 ? data.length : newline);
      if (!this.dropping && this.length + part.length > this.max) {
        this.dropping = true;
        this.parts = [];
        this.tooLong();
      }
      if (!this.dropping && part.length > 0) this.parts.push(part);
      this.length += part.length;
      if (newline < 0) return;
      const { parts, dropping } = this;
      this.parts = [];
      this.length = 0;
      this.dropping = false;
      if (!dropping) this.line(Buffer.concat(parts).toString('utf8'));
      start = newline + 1;
    }
  }

  /** Gives the last line when the bytes ended without a newline. */
  end(): void {
    if (this.parts.length > 0) this.line(Buffer.concat(this.parts).toString('utf8'));
  }
}
