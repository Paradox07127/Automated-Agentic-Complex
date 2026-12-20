import { expect, test } from '@playwright/test';
import { deflateSync } from 'node:zlib';

// The game's rainbow layer on an enhanced 2D card (cards/cardRainbow.ts): the card's canvas holds the game's UI card program's
// colour, from synthetic art (the game's art never ships in the repo).

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Buffer) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** A w x h RGBA PNG of `pixels` (row by row, 0 to 255 each). */
function png(w: number, h: number, pixels: number[][]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: h }, (_, y) => Buffer.from([0, ...pixels.slice(y * w, y * w + w).flat()])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const solid = (px: number[]) => png(4, 4, Array(16).fill(px));

const GREY = [128, 128, 128, 255], SUIT = [200, 40, 40, 128], CLEAR = [0, 0, 0, 0];
/** The strip: three different colours, so no two places a third of a strip apart look alike. */
const LUT = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]];
const STYLE = { base: [0.9, 0.8, 1, 1], tint: [0.9, 0.8, 1, 1], intensity: 0.6, flow: 0.5, affectBase: 0.5, affectEmissive: 1, lutST: [1, 1, 0, 0] };

const IMAGES: Record<string, Buffer> = {
  'face.png': solid(GREY), 'back.png': solid(GREY), 'suit.png': solid(SUIT), 'rank.png': solid(CLEAR), 'colorful.png': solid(GREY),
  'colorful_back.png': solid(GREY), 'gold.png': solid(GREY), 'gold_back.png': solid(GREY), 'noise.png': solid(GREY), 'lut.png': png(3, 1, LUT),
};
const map = (png: string | null, [sx, sy, ox, oy]: number[] = [1, 1, 0, 0]) => ({ png, scale: [sx, sy], offset: [ox, oy] });
const RAINBOW = {
  _RainbowLUT: map('lut.png', STYLE.lutST), _RainbowNoise: map('noise.png'), _RainbowIntensity: STYLE.intensity, _RainbowTint: STYLE.tint,
  _RainbowLutFlowSpeed: STYLE.flow, _RainbowAffectBaseColor: STYLE.affectBase, _RainbowAffectEmissive: STYLE.affectEmissive,
};
const RANKS = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [String(i + 1), 'rank.png']));
const FACE2D = {
  size: [206, 288], face: 'face.png', back: 'back.png', rank: RANKS,
  suit: Object.fromEntries(['spades', 'hearts', 'diamonds', 'clubs'].map((s) => [s, Object.fromEntries(Object.keys(RANKS).map((r) => [r, 'suit.png']))])),
  rank_color: { spades: [0, 0, 0, 1], hearts: [1, 0, 0, 1], diamonds: [1, 0, 0, 1], clubs: [0, 0, 0, 1] },
  styles: {
    colorful: {
      front: { keywords: ['LINEAR_TO_GAMMA', '_PLAYINGCARD_RAINBOW'], properties: { _BaseColorMap: map('colorful.png'), _BaseColor: STYLE.base, ...RAINBOW } },
      back: { keywords: ['LINEAR_TO_GAMMA', '_PLAYINGCARD_RAINBOW'], properties: { _BaseColorMap: map('colorful_back.png'), _BaseColor: STYLE.base, ...RAINBOW } },
    },
    gold: {
      front: { keywords: ['LINEAR_TO_GAMMA'], properties: { _BaseColorMap: map('gold.png'), _BaseColor: [1, 0.96, 0.66, 1], ...RAINBOW } },
      back: { keywords: ['LINEAR_TO_GAMMA'], properties: { _BaseColorMap: map('gold_back.png') } },
    },
  },
};

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const texel = (px: number[]) => [linear(px[0]! / 255), linear(px[1]! / 255), linear(px[2]! / 255), px[3]! / 255];
const mix = (a: number[], b: number[], w: number) => a.map((x, i) => x + (b[i]! - x) * w);

/** The colorful face's colour (0 to 255) at `t` seconds, by the game's UI card program, from the synthetic art above. */
function expected(t: number): number[] {
  const tex = texel(GREY), suit = texel(SUIT), rank = texel(CLEAR);
  let base = STYLE.base.slice(0, 3).map((c, i) => linear(c) * tex[i]!);
  base = mix(base, suit, suit[3]!);
  // The card is a heart: its rank glyph is in hearts' rank colour.
  base = mix(base, [1, 0, 0].map((c, i) => linear(c) * rank[i]!), rank[3]!);
  const coverage = suit[3]! + (1 - suit[3]!) * rank[3]!;
  const n = texel(GREY)[0]!;
  // Linear filtering over the repeating 3 x 1 strip.
  const u = ((n + t * STYLE.flow) * STYLE.lutST[0]! + STYLE.lutST[2]!) * LUT.length - 0.5, i0 = Math.floor(u), w = u - i0;
  const at = (i: number) => texel(LUT[((i % LUT.length) + LUT.length) % LUT.length]!);
  const L = mix(at(i0), at(i0 + 1), w);
  const Rk = L.slice(0, 3).map((c, i) => c * L[3]! * linear(STYLE.tint[i]!) * (1 - coverage));
  const c = mix(base, Rk, STYLE.affectBase * Math.min(1, Math.max(0, STYLE.intensity))).map((x, i) => x + Rk[i]! * STYLE.intensity * STYLE.affectEmissive);
  return c.map((x) => Math.max(1.055 * Math.max(x, 0) ** (1 / 2.4) - 0.055, 0) * 255);
}

test.beforeEach(async ({ page }) => {
  await page.route('**/game-ui/**', (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop()!;
    if (name === 'face2d.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(FACE2D) });
    if (name.endsWith('.json')) return route.fulfill({ contentType: 'application/json', body: '{}' });
    return route.fulfill({ contentType: 'image/png', body: IMAGES[name] ?? png(1, 1, [CLEAR]) });
  });
});

/** The colorful card's canvas pixel at its centre and the time it was drawn at: read in an animation frame after the one the
 *  card drew in, which shares its time. */
const read = (page: import('@playwright/test').Page) =>
  page.evaluate(() => new Promise<{ t: number; px: number[] }>((resolve) => requestAnimationFrame((ts) => {
    const c = document.querySelector<HTMLCanvasElement>('[data-enh="colorful"] canvas')!;
    resolve({ t: ts / 1000, px: [...c.getContext('2d')!.getImageData(c.width >> 1, c.height >> 1, 1, 1).data] });
  })));

test('a colorful card draws the game\'s rainbow layer over itself, flowing with time', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => void (m.type() === 'error' && /rainbow/i.test(m.text()) && errors.push(m.text())));
  await page.goto('about:blank');
  await page.goto('stack.html#/cards?demo=peek');
  const canvas = page.locator('[data-enh="colorful"] canvas').first();
  await expect(canvas).toBeAttached();
  await expect(canvas).toHaveAttribute('aria-hidden', 'true');
  await expect.poll(async () => (await read(page)).px[3], { timeout: 10_000 }).toBe(255);
  const first = await read(page);
  first.px.slice(0, 3).forEach((v, i) => expect(Math.abs(v - expected(first.t)[i]!), `channel ${i} at t ${first.t}: ${first.px} vs ${expected(first.t)}`).toBeLessThanOrEqual(3));
  await page.waitForTimeout(300);
  const later = await read(page);
  later.px.slice(0, 3).forEach((v, i) => expect(Math.abs(v - expected(later.t)[i]!), `channel ${i} at t ${later.t}`).toBeLessThanOrEqual(3));
  expect(later.t - first.t).toBeGreaterThan(0.2);
  expect(Math.max(...later.px.slice(0, 3).map((v, i) => Math.abs(v - first.px[i]!)))).toBeGreaterThan(10);
  // A style whose material has no rainbow keyword draws none, nor does a plain card.
  await expect(page.locator('[data-enh="gold"]').first()).toBeAttached();
  await expect(page.locator('[data-enh="gold"] canvas')).toHaveCount(0);
  await expect(page.locator('[data-suit="clubs"]:not([data-enh]) canvas')).toHaveCount(0);
  expect(errors).toEqual([]);
});
