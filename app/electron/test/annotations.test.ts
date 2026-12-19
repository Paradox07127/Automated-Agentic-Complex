// Her annotations (src/common/annotations.ts): what of agentd's list is kept, and where each lands in the page.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY } from '../src/common/attention.ts';
import { boxAt, globalToPage, MAX_ANNOTATIONS, pageAnnotation, parseAnnotations, placeAnnotations, pointerStart } from '../src/common/annotations.ts';
import type { NativeImage } from 'electron';
import { textColumn } from '../src/main/stream/page-type.ts';
import { matchPage } from '../src/main/stream/page-surface.ts';
import { handleAnnotations } from '../src/main/wiring.ts';

const rect = { x: 10, y: 20, width: 100, height: 40 };
const win = (id: number, x: number, y: number) => ({ id, pid: 1, layer: 0, alpha: 1, bounds: { x, y, w: 800, h: 600 } });

test('page typography survives window placement and DPI scaling without arbitrary styles', () => {
  const typography = { family: 'mono', size: 15, weight: 600, ink: '#abcd90', paper: '#121212', layout: 'inline' };
  const note = { id: 'memo', kind: 'note', text: 'Verify', window_id: 9, rect, typography };
  const { annotations, invalid } = parseAnnotations({ annotations: [note,
    { ...note, id: 'bad', typography: { ...typography, paper: 'url(x)' } },
    { ...note, id: 'action', kind: 'ring' }] });
  assert.equal(invalid, 2);
  const { placed } = placeAnnotations(annotations, [win(9, 100, 200)]);
  const page = pageAnnotation(placed[0]!, { helperY: appKitY, mainHeight: 900, fromC3: b => b,
    visible: { x: 0, y: 0, w: 1600, h: 900 }, scale: 2 });
  assert.deepEqual(page.typography, typography);
  assert.equal(page.rect.x, 55);
});

test('nearby glyph rows constrain inline text to the clear column above a separator', () => {
  const width = 360, height = 182;
  const pixels = Buffer.alloc(width * height * 4, 255);
  const paint = (x: number, y: number, w: number, h: number) => {
    for (let j = y; j < y + h; j++) pixels.fill(0, 4 * (j * width + x), 4 * (j * width + x + w));
  };
  paint(240, 0, 120, height);
  paint(10, 152, 220, 1);
  assert.equal(textColumn(pixels, width, height, 66, 110, '#ffffff'), null);
  // Three rows of fixed-pitch H shapes on the left, a different pane on the right.
  for (const y of [20, 44, 68]) {
    for (let x = 20; x < 194; x += 9) {
      paint(x, y, 1, 14);
      paint(x + 5, y, 1, 14);
      paint(x, y + 6, 6, 1);
    }
  }
  const result = textColumn(pixels, width, height, 66, 110, '#ffffff')!;
  assert.equal(result.style.family, 'mono');
  assert.equal(result.space.x, 20);
  assert.equal(result.space.lineHeight, 24);
  assert.ok(result.space.x + result.space.width < 240);
  assert.ok(result.space.y + result.space.height < 152);
  assert.ok(result.space.y - result.space.above > 81);
});

test('a note under the right of two columns takes the right column\'s ink and the left one stops at the gutter', () => {
  const width = 360, height = 182;
  const picture = (left: boolean, right: boolean) => {
    const pixels = Buffer.alloc(width * height * 4, 255);
    const paint = (x: number, y: number, w: number, h: number, bgr: readonly number[]) => {
      for (let j = y; j < y + h; j++) {
        for (let i = x; i < x + w; i++) pixels.set(bgr, 4 * (j * width + i));
      }
    };
    // Fixed-pitch H rows: black on the left, red on the right, over one shared blank band.
    for (const y of [20, 44, 68]) {
      for (const [on, from, to, bgr] of [[left, 20, 150, [0, 0, 0]], [right, 200, 330, [32, 32, 176]]] as const) {
        if (!on) continue;
        for (let x = from; x < to; x += 9) {
          paint(x, y, 1, 14, bgr);
          paint(x + 5, y, 1, 14, bgr);
          paint(x, y + 6, 6, 1, bgr);
        }
      }
    }
    return pixels;
  };
  const both = picture(true, true);
  const alone = textColumn(picture(false, true), width, height, 250, 110, '#ffffff')!;
  const under = textColumn(both, width, height, 250, 110, '#ffffff')!;
  assert.equal(under.style.ink, alone.style.ink);
  assert.notEqual(under.style.ink, textColumn(picture(true, false), width, height, 66, 110, '#ffffff')!.style.ink);
  assert.equal(under.space.x, 200);
  assert.deepEqual(under.space, alone.space);
  const left = textColumn(both, width, height, 66, 110, '#ffffff')!;
  assert.equal(left.space.x, 20);
  assert.ok(left.space.x + left.space.width <= 200);
});

test('only host measurements are projected from native offsets to CSS pixels', () => {
  const space = { x: -60, y: 10, width: 480, height: 120, above: 10, size: 32, lineHeight: 52 };
  const { annotations } = parseAnnotations({ annotations: [{ id: 'm', kind: 'note', text: 'read', rect, space }] });
  assert.equal(annotations[0].space, undefined);
  const mapped = pageAnnotation({ ...annotations[0], space }, { helperY: appKitY, mainHeight: 900,
    fromC3: b => b, visible: { x: 0, y: 0, w: 1600, h: 900 }, scale: 2 });
  assert.deepEqual(mapped.space, { x: -30, y: 5, width: 240, height: 60, above: 5, size: 16, lineHeight: 26 });
});

test('only a new inline note samples its own tile and a textured area keeps the specified fill', () => {
  const typography = { family: 'mono', size: 15, weight: 600, ink: '#abcd90', paper: '#121212', layout: 'inline' };
  const { annotations } = parseAnnotations({ annotations: [
    { id: 'a', kind: 'note', text: 'one', rect, typography, window_id: 7 },
    { id: 'b', kind: 'note', text: 'two', rect: { ...rect, x: 20 }, typography, window_id: 7 },
    { id: 'c', kind: 'note', text: 'elsewhere', rect, typography, window_id: 8 },
  ] });
  const surface = {
    picture: { data: 'AA==', width: 900, height: 400, views: [{ x: 0, y: 0, width: 800, height: 400 },
      { x: 800, y: 100, width: 100, height: 50 }] },
    screens: [{ x: 0, y: 0, width: 800, height: 400 }, { x: -200, y: 0, width: 200, height: 100 }],
    target: { windowId: 7, bounds: { x: -180, y: 0, width: 140, height: 100 } },
  };
  let decodes = 0;
  const decoder = { createFromBuffer: () => {
    decodes++;
    return { getSize: () => surface.picture, crop: ({ x, y, width, height }: typeof rect) => {
      assert.equal(y, 110);
      const data = Buffer.alloc(width * height * 4, Buffer.from([0x56, 0x34, 0x12, 255]));
      if (x !== 815) data.fill(255, 0, 80);
      return { toBitmap: () => data };
    } } as unknown as NativeImage;
  } };
  const result = matchPage(annotations, [], surface, decoder);
  assert.deepEqual(result.map(a => a.typography?.paper), ['#123456', '#121212', '#121212']);
  assert.deepEqual(matchPage(annotations, result, surface, decoder), result);
  assert.equal(decodes, 1);
});

test('an invalid annotation is dropped whole and counted; the rest keep their order', () => {
  const body = { annotations: [
    { id: 'a1', kind: 'box', rect },
    { id: '', kind: 'box', rect },
    { id: 'x'.repeat(65), kind: 'box', rect },
    { id: 'a2', kind: 'star', rect },
    { id: 'a3', kind: 'box', rect: { ...rect, width: 0 } },
    { id: 'a4', kind: 'box', rect: { ...rect, x: Number.NaN } },
    { id: 'a5', kind: 'arrow', rect },
    { id: 'a6', kind: 'label', rect },
    { id: 'a7', kind: 'label', rect, text: '字'.repeat(81) },
    { id: 'a8', kind: 'box', rect, window_id: 0 },
    { id: 'a9', kind: 'box', rect, window_id: 1.5 },
    { id: 'b1', kind: 'box', rect, draw_ms: 2001 },
    { id: 'a1', kind: 'ring', rect },
    'box',
    { id: 'b2', kind: 'pointer', rect, from: { x: 1, y: 2 }, text: '字'.repeat(80), window_id: 7, draw_ms: 0 },
    { id: 'b3', kind: 'ring', rect, from: { x: 1, y: 2 } },
  ] };
  const { annotations, invalid, extra } = parseAnnotations(body);
  assert.deepEqual([invalid, extra], [13, 0]);
  assert.deepEqual(annotations, [
    { id: 'a1', kind: 'box', rect: { x: 10, y: 20, w: 100, h: 40 }, draw_ms: 300 },
    { id: 'b2', kind: 'pointer', rect: { x: 10, y: 20, w: 100, h: 40 }, from: { x: 1, y: 2 }, text: '字'.repeat(80), window_id: 7, draw_ms: 0 },
    // `from` only for arrow and pointer.
    { id: 'b3', kind: 'ring', rect: { x: 10, y: 20, w: 100, h: 40 }, draw_ms: 300 },
  ]);
  assert.deepEqual(parseAnnotations({}), { annotations: [], invalid: 0, extra: 0 });
});

test('an ink stroke tracks its window on a left display at 2x scale and rejects corrupt geometry', () => {
  const { annotations, invalid } = parseAnnotations({ annotations: [
    { id: 'route', kind: 'ink', window_id: 4, points: [{ x: 0, y: 1 }, { x: 1, y: 0 }], rect, draw_ms: 420 },
    { id: 'jump', kind: 'path', rect, points: [{ x: -0.1, y: 0 }, { x: 1, y: 0 }] },
    { id: 'empty', kind: 'arc', rect, angles: [10, 370] },
    { id: 'blank', kind: 'hand', rect },
  ] });
  assert.equal(invalid, 3);
  const { placed } = placeAnnotations(annotations, [win(4, -880, 110)]);
  const a = pageAnnotation(placed[0], { helperY: appKitY, mainHeight: 900, fromC3: b => b,
    visible: { x: -960, y: 0, w: 960, h: 900 }, scale: 2 });
  assert.deepEqual(a.points, [{ x: 45, y: 85 }, { x: 95, y: 65 }]);
  assert.equal(a.drawMs, 420);
});

test('a style of a known stroke and a #RRGGBB color goes along with the list; any other is none', () => {
  const ink = { stroke: 'ink', color: '#1c1a17' };
  assert.deepEqual(parseAnnotations({ annotations: [{ id: 'a1', kind: 'box', rect }], style: ink }).style, ink);
  assert.deepEqual(parseAnnotations({ annotations: [], style: { stroke: 'ink', color: '#1C1A17', width: 3 } }).style,
    { stroke: 'ink', color: '#1C1A17' });
  for (const style of [undefined, null, 'ink', [ink], { stroke: 'chalk', color: '#1c1a17' }, { color: '#1c1a17' }, { stroke: 'ink' },
    { stroke: 'ink', color: '#1c1a1' }, { stroke: 'ink', color: '#1c1a17ff' }, { stroke: 'ink', color: 'black' },
    { stroke: 'ink', color: '#1c1a1g' }, { stroke: 'ink', color: 0x1c1a17 }]) {
    assert.equal('style' in parseAnnotations({ annotations: [{ id: 'a1', kind: 'box', rect }], style }), false, JSON.stringify(style));
  }
});

test('a feed `annotations` event hands the overlay its list and its style', () => {
  const set: unknown[][] = [];
  const overlay = { set: (...args: unknown[]) => void set.push(args) };
  const ink = { stroke: 'ink', color: '#1c1a17' };
  handleAnnotations({ event: 'annotations', id: null, data: JSON.stringify({ annotations: [{ id: 'a1', kind: 'box', rect }], style: ink }) },
    overlay, () => {}, () => {});
  handleAnnotations({ event: 'annotations', id: null, data: JSON.stringify({ annotations: [] }) }, overlay, () => {}, () => {});
  assert.deepEqual(set, [[[{ id: 'a1', kind: 'box', rect: { x: 10, y: 20, w: 100, h: 40 }, draw_ms: 300 }], ink], [[], undefined]]);
});

test('a pointer without `from` starts at the top half of her figure; an arrow still needs one', () => {
  const { annotations, invalid } = parseAnnotations({ annotations: [
    { id: 'p1', kind: 'pointer', rect, window_id: 7 },
    { id: 'p2', kind: 'pointer', rect, from: { x: 5, y: 6 }, window_id: 7 },
    { id: 'p3', kind: 'pointer', rect, from: { x: 5 } },
    { id: 'a1', kind: 'arrow', rect },
  ] });
  assert.equal(invalid, 2);
  assert.deepEqual(annotations[0], { id: 'p1', kind: 'pointer', rect: { x: 10, y: 20, w: 100, h: 40 }, window_id: 7, draw_ms: 300 });
  // Her figure in C3 (AppKit, y up) on a 900 high main display: 280 high, its top 320 down from the display's top.
  const start = pointerStart({ x: 700, y: 300, w: 180, h: 280 }, appKitY, 900);
  assert.deepEqual(start, { x: 790, y: 390 });
  const { placed } = placeAnnotations(annotations, [win(7, 300, 200)], start);
  assert.deepEqual(placed.map((a) => a.from), [{ x: 790, y: 390 }, { x: 305, y: 206 }]);
  assert.equal(placeAnnotations(annotations, [win(7, 300, 200)], null).placed[0]!.from, undefined);
});

test(`past ${MAX_ANNOTATIONS} annotations the rest are cut`, () => {
  const list = Array.from({ length: 11 }, (_, i) => ({ id: `a${i}`, kind: 'box', rect }));
  const { annotations, invalid, extra } = parseAnnotations({ annotations: list });
  assert.deepEqual(annotations.map((a) => a.id), ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']);
  assert.deepEqual([invalid, extra], [0, 3]);
});

const list = parseAnnotations({ annotations: [
  { id: 'free', kind: 'box', rect },
  { id: 'on7', kind: 'arrow', rect, from: { x: 5, y: 6 }, window_id: 7 },
] }).annotations;

test('an annotation on a window is in its window\'s coordinates and moves with it', () => {
  const at = placeAnnotations(list, [win(7, 300, 200)]);
  assert.deepEqual(at.gone, []);
  assert.deepEqual(at.placed[0]!.rect, { x: 10, y: 20, w: 100, h: 40 });
  assert.deepEqual([at.placed[1]!.rect, at.placed[1]!.from], [{ x: 310, y: 220, w: 100, h: 40 }, { x: 305, y: 206 }]);
  const moved = placeAnnotations(list, [win(7, 500, 260)]);
  assert.deepEqual([moved.placed[1]!.rect, moved.placed[1]!.from], [{ x: 510, y: 280, w: 100, h: 40 }, { x: 505, y: 266 }]);
  // Before the first windows.list it is not shown, nor gone.
  assert.deepEqual(placeAnnotations(list, null), { placed: [list[0]], gone: [] });
});

test('a press is in the topmost box under it; the other kinds take none', () => {
  const placed = parseAnnotations({ annotations: [
    { id: 'big', kind: 'box', rect: { x: 0, y: 0, width: 400, height: 300 } },
    { id: 'small', kind: 'box', rect: { x: 100, y: 100, width: 50, height: 20 } },
    { id: 'ring', kind: 'ring', rect: { x: 500, y: 200, width: 50, height: 50 } },
    { id: 'p', kind: 'pointer', rect: { x: 500, y: 200, width: 50, height: 50 } },
  ] }).annotations;
  assert.equal(boxAt(placed, { x: 120, y: 110 })?.id, 'small');
  assert.equal(boxAt(placed, { x: 10, y: 10 })?.id, 'big');
  assert.equal(boxAt(placed, { x: 520, y: 220 }), null);
  assert.equal(boxAt(placed, { x: 400, y: 10 }), null, 'the right edge is outside');
});

test('a window no longer listed takes its annotations with it', () => {
  assert.deepEqual(placeAnnotations(list, [win(8, 0, 0)]), { placed: [list[0]], gone: ['on7'] });
});

test('in the page: CSS px from the top left of the covered visible frame', () => {
  // macOS: a 1440×900 main display, visible frame below a 25 pt menu bar; the placement space is AppKit's, y up.
  const space = { helperY: appKitY, mainHeight: 900, fromC3: (b: { x: number; y: number; w: number; h: number }) => b,
    visible: { x: 0, y: 0, w: 1440, h: 875 }, scale: 1 };
  assert.deepEqual(globalToPage({ x: 310, y: 220, w: 100, h: 40 }, space), { x: 310, y: 195, width: 100, height: 40 });
  // At 2 placement units per CSS px (Windows at 200 %), helper y down.
  const hi = { helperY: (top: number) => top, mainHeight: 1800, fromC3: (b: { x: number; y: number; w: number; h: number }) => ({ ...b, y: 1800 - b.y - b.h }),
    visible: { x: 0, y: 80, w: 2880, h: 1720 }, scale: 2 };
  assert.deepEqual(globalToPage({ x: 200, y: 100, w: 400, h: 60 }, hi), { x: 100, y: 50, width: 200, height: 30 });
  const placed = placeAnnotations(list, [win(7, 300, 200)]).placed[1]!;
  assert.deepEqual(pageAnnotation(placed, space),
    { id: 'on7', kind: 'arrow', rect: { x: 310, y: 195, width: 100, height: 40 }, from: { x: 305, y: 181 }, drawMs: 300 });
});

test('a sketch keeps its pen lifts when projected and rejects incomplete strokes', () => {
  const points = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  const { annotations, invalid } = parseAnnotations({ annotations: [[2], [1], [2, 2], [3]].map((breaks, i) =>
    ({ id: String(i), kind: 'sketch', rect, points, breaks })) });
  assert.equal(invalid, 3);
  const page = pageAnnotation(annotations[0]!, { helperY: appKitY, mainHeight: 500, fromC3: b => b,
    visible: { x: 0, y: 0, w: 640, h: 500 }, scale: 1 });
  assert.deepEqual(page.breaks, [2]);
  assert.deepEqual(page.points?.at(-1), { x: 10, y: 60 });
});
