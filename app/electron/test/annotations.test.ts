import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY } from '../src/common/attention.ts';
import { pageAnnotation, parseAnnotations, placeAnnotations } from '../src/common/annotations.ts';

const rect = { x: 10, y: 20, width: 100, height: 40 };

test('an ink stroke tracks its window on a left display at 2x scale and rejects corrupt geometry', () => {
  const { annotations, invalid } = parseAnnotations({ annotations: [
    { id: 'route', kind: 'ink', window_id: 4, points: [{ x: 0, y: 1 }, { x: 1, y: 0 }], rect, draw_ms: 420 },
    { id: 'jump', kind: 'path', rect, points: [{ x: -0.1, y: 0 }, { x: 1, y: 0 }] },
    { id: 'empty', kind: 'arc', rect, angles: [10, 370] },
    { id: 'blank', kind: 'hand', rect },
  ] });
  assert.equal(invalid, 3);
  const { placed } = placeAnnotations(annotations, [{ id: 4, pid: 1, layer: 0, alpha: 1, bounds: { x: -880, y: 110, w: 800, h: 600 } }]);
  const a = pageAnnotation(placed[0], { helperY: appKitY, mainHeight: 900, fromC3: b => b,
    visible: { x: -960, y: 0, w: 960, h: 900 }, scale: 2 });
  assert.deepEqual(a.points, [{ x: 45, y: 85 }, { x: 95, y: 65 }]);
  assert.equal(a.drawMs, 420);
});
