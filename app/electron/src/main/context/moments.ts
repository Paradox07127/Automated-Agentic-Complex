// The pictures of 一起看: a small gray one agentd tells changes by, the part with the words, the whole for a model, and four moments in one.
import type { NativeImage, nativeImage } from 'electron';
import { MODEL_SIDE } from './window-read.ts';

export type Images = Pick<typeof nativeImage, 'createFromBuffer' | 'createFromBitmap'>;

/** agentd's GRAY (api/watch.py). */
const GRAY = { width: 128, height: 72 };
/** Pixels of one moment, whatever the window's shape: 320 x 180 of a film. */
const MOMENT_AREA = 320 * 180;
/** Subtitles and a game's dialogue stand in this lower share of the window. */
const WORDS_SHARE = 0.4;

export function grayOf(image: NativeImage): string {
  const bgra = image.resize(GRAY).toBitmap(), gray = Buffer.alloc(GRAY.width * GRAY.height);
  for (let i = 0; i < gray.length; i++) gray[i] = (bgra[4 * i]! * 29 + bgra[4 * i + 1]! * 150 + bgra[4 * i + 2]! * 77) >> 8;
  return gray.toString('base64');
}

function shrunk(image: NativeImage, scale: number): NativeImage {
  const { width, height } = image.getSize();
  return scale < 1 ? image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' }) : image;
}

export function momentOf(image: NativeImage): NativeImage {
  const { width, height } = image.getSize();
  return shrunk(image, Math.sqrt(MOMENT_AREA / (width * height)));
}

/** As a JPEG (base64). */
export function wholeOf(image: NativeImage): string {
  const { width, height } = image.getSize();
  return shrunk(image, MODEL_SIDE / Math.max(width, height)).toJPEG(80).toString('base64');
}

export function wordsOf(image: NativeImage): { format: 'jpeg'; width: number; height: number; data: string } {
  const { width, height } = image.getSize(), rows = Math.round(height * WORDS_SHARE);
  return { format: 'jpeg', width, height: rows, data: image.crop({ x: 0, y: height - rows, width, height: rows }).toJPEG(90).toString('base64') };
}

/** 1 to 4, three pixels wide and five high. */
const DIGITS = ['010110010010111', '110001010100111', '110001010001110', '101101111001001'];
const DOT = 4, BADGE = { width: 5 * DOT, height: 7 * DOT };

/** Writes the number of the moment in the lower right corner of its tile, white on black. */
function number(whole: Buffer, row: number, right: number, bottom: number, n: number): void {
  const { width, height } = BADGE;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const column = Math.floor(x / DOT) - 1, line = Math.floor(y / DOT) - 1;
    const lit = column >= 0 && column < 3 && line >= 0 && line < 5 && DIGITS[n]![line * 3 + column] === '1';
    whole.fill(lit ? 255 : 0, ((bottom - height + y) * row + right - width + x) * 4, ((bottom - height + y) * row + right - width + x) * 4 + 3);
  }
}

/** `moments` in the order of time, two in a row and numbered from 1, as one JPEG (base64). Black stands where one is missing; the last is there. */
export function together(images: Images, moments: readonly (NativeImage | undefined)[]): string {
  const last = moments.at(-1)!.getSize(), width = Math.max(last.width, BADGE.width), height = Math.max(last.height, BADGE.height);
  const whole = Buffer.alloc(width * 2 * height * 2 * 4);
  for (let i = 3; i < whole.length; i += 4) whole[i] = 255;
  moments.forEach((moment, n) => {
    if (!moment) return;
    const size = moment.getSize(), tile = (size.width === width && size.height === height ? moment : moment.resize({ width, height })).toBitmap();
    const left = (n % 2) * width * 4, top = (n >> 1) * height;
    for (let y = 0; y < height; y++) tile.copy(whole, (top + y) * width * 2 * 4 + left, y * width * 4, (y + 1) * width * 4);
    number(whole, width * 2, (n % 2 + 1) * width, top + height, n);
  });
  return images.createFromBitmap(whole, { width: width * 2, height: height * 2 }).toJPEG(80).toString('base64');
}
