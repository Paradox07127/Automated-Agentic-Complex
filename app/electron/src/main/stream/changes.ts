// Compare decoded pixels of the already filtered stream only. The helper, daemon and
// model never receive a second picture or a per-tile color sample from this comparison.
import type { Picture } from '../../common/capture.ts';

type Image = Pick<Picture, 'width' | 'height' | 'data'>;
export type DecodePixels = (image: Image) => Buffer | null;
const SIDE = 64;

/** One byte per square, relative to a single identified frame. A gap breaks continuity. */
export class FrameChanges {
  private previous: { seq: number; image: Image; pixels?: Buffer } | null = null;
  private tracking = false;
  private readonly decode?: DecodePixels;

  constructor(decode?: DecodePixels) { this.decode = decode; }

  track(on: boolean) {
    this.tracking = on;
    if (!on && this.previous) delete this.previous.pixels;
  }

  reset() {
    this.previous = null;
  }

  offer(seq: number, image: Image, gap = false): Record<string, unknown> {
    const prior = this.previous;
    this.previous = { seq, image };
    if (gap) return { gap: true };
    if (!prior || !this.tracking || !this.decode || image.width !== prior.image.width ||
        image.height !== prior.image.height) return {};
    if (prior.image.data === image.data) {
      this.previous.pixels = prior.pixels;
      return {};
    }
    const { width, height } = image;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
        width > 2560 || height > 2560) return {};
    try {
      const after = this.decode(image), bytes = width * height * 4;
      if (after?.length !== bytes) return {};
      this.previous.pixels = after;
      const before = prior.pixels ?? this.decode(prior.image);
      if (before?.length !== bytes) return {};
      const columns = Math.ceil(width / SIDE);
      const differences = Buffer.alloc(columns * Math.ceil(height / SIDE));
      const stride = width * 4;
      for (let y = 0; y < height; y++) {
        const start = stride * y, end = start + stride;
        if (after.compare(before, start, end, start, end) === 0) continue;
        const row = Math.floor(y / SIDE) * columns;
        for (let i = 0; i < columns; i++) {
          if (differences[row + i]) continue;
          const left = start + i * SIDE * 4, right = Math.min(end, left + SIDE * 4);
          if (after.compare(before, left, right, left, right) !== 0) differences[row + i] = 1;
        }
      }
      return { regions: { base_seq: prior.seq, changed: differences.toString('base64') } };
    } catch {
      // The next action can require an exact shared image even if the local decoder was unavailable.
      return {};
    }
  }
}
