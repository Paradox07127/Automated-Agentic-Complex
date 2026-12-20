// Her annotations (src/common/annotations.ts): what of agentd's list is kept, and where each lands in the page.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY } from '../src/common/attention.ts';
import { boxAt, pageAnnotation, parseAnnotations, placeAnnotations } from '../src/common/annotations.ts';

const rect = { x: 10, y: 20, width: 100, height: 40 };
const win = (id: number, x: number, y: number) => ({ id, pid: 1, layer: 0, alpha: 1, bounds: { x, y, w: 800, h: 600 } });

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
