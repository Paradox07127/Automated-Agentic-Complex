// Where and when the small dragon's window stands (src/main/visitor-overlay.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Box } from '../src/common/c3.ts';
import { VisitorOverlayWindow } from '../src/main/visitor-overlay.ts';
import { fakeWindow } from './fake-window.ts';

test('the dragon comes to the corner away from her, one at a time, and leaves when it is no longer welcome', () => {
  const made: string[][] = [], now = { welcome: false, figure: { x: 1000, y: 0, w: 200, h: 500 } as unknown as Box };
  const overlay = new VisitorOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/visitor', cursor: () => ({ x: 0, y: 0 }),
    makeWindow: () => { const w = fakeWindow(90 + made.length); made.push(w.calls); return w.win; },
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }), fromC3: (b) => b as never,
    screens: () => [{ id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 70, w: 1440, h: 805 } }],
    register: () => {}, unregister: () => {}, baseOps: new Map(), figure: () => now.figure, welcome: () => now.welcome,
  });
  overlay.come(1);
  assert.equal(made.length, 0, 'not while the switch is off');
  now.welcome = true;
  overlay.come(1);
  overlay.come(2);
  assert.equal(made.length, 1);
  assert.ok(made[0]!.includes('bounds 0,590 200x240'), made[0]!.join());
  now.welcome = false;
  overlay.changed();
  assert.equal(overlay.open, false);
  now.welcome = true;
  now.figure = { x: 100, y: 0, w: 200, h: 500 } as unknown as Box;
  overlay.come(3);
  assert.ok(made[1]!.includes('bounds 1240,590 200x240'), made[1]!.join());
  overlay.stop();
});
