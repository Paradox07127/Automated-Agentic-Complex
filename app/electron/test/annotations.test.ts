import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY } from '../src/common/attention.ts';
import { pageAnnotation, placeAnnotations, readAnnotations } from '../src/common/annotations.ts';
import { handleAnnotations } from '../src/main/wiring.ts';

const rect = { x: 10, y: 20, width: 100, height: 40 };

test('an ink stroke tracks its window on a left display at 2x scale', () => {
  const { annotations } = readAnnotations({ annotations: [
    { id: 'route', kind: 'ink', window_id: 4, points: [{ x: 0, y: 1 }, { x: 1, y: 0 }], rect, draw_ms: 420 },
  ] });
  const { placed } = placeAnnotations(annotations, [{ id: 4, pid: 1, layer: 0, alpha: 1, bounds: { x: -880, y: 110, w: 800, h: 600 } }]);
  const a = pageAnnotation(placed[0], { helperY: appKitY, mainHeight: 900, fromC3: b => b,
    visible: { x: -960, y: 0, w: 960, h: 900 }, scale: 2 });
  assert.deepEqual(a.points, [{ x: 45, y: 85 }, { x: 95, y: 65 }]);
  assert.equal(a.drawMs, 420);
});

test('at most eight annotations are drawn, one per id, over 300 ms when agentd names no time', () => {
  const box = (n: number) => ({ id: `b${n}`, kind: 'box' as const, rect });
  const { annotations, extra } = readAnnotations({ annotations: [box(0), box(0), ...Array.from({ length: 9 }, (_, i) => box(i + 1))] });
  assert.deepEqual([annotations.map((a) => a.id), extra], [['b0', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7'], 2]);
  assert.equal(annotations[0]!.draw_ms, 300);
});

test('the window a mark is about is pointed at, also when the mark stays in its place on the screen', () => {
  const pointed: number[][] = [];
  handleAnnotations({ event: 'annotations', id: '1', data: JSON.stringify({ annotations: [
    { id: 'm1', kind: 'ring', rect, window_id: 4 }, { id: 'm2', kind: 'arrow', rect, about: 7, from: { x: 0, y: 0 } },
  ] }) }, null, (ids) => pointed.push(ids), () => {});
  assert.deepEqual(pointed, [[7, 4]]);
});
