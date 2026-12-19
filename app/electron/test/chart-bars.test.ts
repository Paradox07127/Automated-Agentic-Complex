// A bar chart measured on a picture (src/main/stream/bars.ts): a bar cut by the picture's edge makes the series unreadable.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measureBars } from '../src/main/stream/bars.ts';

const W = 160, H = 100, BASE = 72;

function chart(heights: number[], extra?: { x: number; w: number; h: number }) {
  const pixels = Buffer.alloc(W * H * 4, 240);
  const block = (x: number, w: number, h: number) => {
    for (let y = BASE - h; y < BASE; y++) {
      for (let i = x; i < x + w; i++) pixels[4 * (y * W + i)] = 100;
    }
  };
  heights.forEach((h, i) => block(15 + i * 24, 16, h));
  if (extra) block(extra.x, extra.w, extra.h);
  return measureBars(pixels, W, H);
}

test('a five-bar series inside the picture names its tallest bar as the peak', () => {
  assert.deepEqual(chart([60, 22, 45, 12, 32]), [
    { x: 15, y: 12, width: 112, height: 60 },
    { x: 15, y: 12, width: 16, height: 60 },
  ]);
});

test('a tallest bar cut by the top edge leaves the chart unread instead of naming the second bar', () => {
  assert.deepEqual(chart([BASE, 22, 45, 12, 32]), []);
});

test('a bar cut by the right edge one step past the series leaves the chart unread', () => {
  assert.deepEqual(chart([60, 22, 45, 12, 32], { x: 135, w: W - 135, h: 20 }), []);
});
