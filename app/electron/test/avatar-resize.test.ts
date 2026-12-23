import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PageSession } from '../src/common/page.ts';
import type { Rect } from '../src/common/placement.ts';
import { ResizeOverlayWindow } from '../src/main/placement/resize-overlay.ts';
import { fakeWindow } from './fake-window.ts';

const START: Rect = { x: 700, y: 300, w: 120, h: 200 };

/** `k`: the display's scale; Windows' placement units are pixels. */
function overlayOn(k = 1, ground = 0) {
  const { win, calls, emit } = fakeWindow(42);
  const placed: string[] = [];
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let cursor = { x: 0, y: 0 };
  const listeners = new Set<(at: { x: number; y: number }) => void>();
  const overlay = new ResizeOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/resize',
    makeWindow: () => win,
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x / k, y: 900 - (r.y + r.h) / k, width: r.w / k, height: r.h / k }),
    fromC3: (b) => b, cursor: () => cursor,
    presses: (l) => {
      listeners.add(l);
      return () => { listeners.delete(l); };
    },
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    target: {
      resizeStart: () => ({ frame: START, scale: 1, visible: { x: 0, y: 0, w: 1440, h: 875 }, ground }),
      resizePreview: (s) => placed.push(`preview ${s}`),
      resizeGround: (g) => placed.push(`ground ${g}`),
      resizeCommit: (s, g) => placed.push(`commit ${s} ${g}`),
      followResize() {},
    },
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  const press = (at: { x: number; y: number }) => { for (const l of [...listeners]) l(at); };
  return { overlay, calls, emit, placed, call, pushed, press, setCursor: (p: { x: number; y: number }) => { cursor = p; } };
}

test('resize keys and clicks: Esc cancels back to the entry, Return is left to the page, a press outside cancels', () => {
  const o = overlayOn();
  o.overlay.begin();
  const panel = { x: 1000, y: 600, width: 260, height: 140 };
  o.call('window.setInteractiveRegions', [panel]);
  // A press in a region keys the window, as a desktop panel's requestKey does.
  o.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left', x: 1010, y: 610 });
  assert.deepEqual(o.calls.slice(-2), ['focusable true', 'focus']);
  // C3 y up: page y 650 is 875 − 650 = 225.
  o.press({ x: 1100, y: 225 });
  assert.equal(o.overlay.open, true);
  o.call('resize.set', 1.5);
  o.call('resize.setGround', 80);
  let prevented = 0;
  for (const key of ['a', 'Enter']) o.emit('before-input-event', { preventDefault: () => { prevented += 1; } }, { type: 'keyDown', key });
  assert.deepEqual([o.overlay.open, prevented], [true, 0], 'Return reaches the page, whose number boxes take it');
  o.emit('before-input-event', { preventDefault: () => { prevented += 1; } }, { type: 'keyDown', key: 'Escape' });
  assert.deepEqual([o.overlay.open, prevented, o.placed.slice(-2)], [false, 1, ['preview 1', 'ground 0']]);
  assert.equal(o.placed.filter((l) => l.startsWith('commit')).length, 0);

  o.overlay.begin();
  o.call('window.setInteractiveRegions', [panel]);
  o.press({ x: 100, y: 600 });
  assert.equal(o.overlay.open, false);
  assert.deepEqual(o.placed.at(-1), 'ground 0', 'a cancel without a change sends nothing');
});

for (const event of ['render-process-gone', 'unresponsive']) {
  test(`a page that is ${event === 'unresponsive' ? 'hung' : 'gone'} cancels the edit and lets clicks through again`, () => {
    const o = overlayOn();
    try {
      o.overlay.begin();
      o.call('window.setInteractiveRegions', [{ x: 688, y: 363, width: 260, height: 140 }]);
      o.setCursor({ x: 700, y: 400 });
      o.overlay.tick();
      o.call('resize.set', 1.5);
      o.emit(event);
      assert.equal(o.calls.filter((c) => c.startsWith('ignore')).at(-1), 'ignore true', 'the window takes the pointer');
      assert.equal(o.overlay.open, false);
      assert.deepEqual(o.calls.slice(-3), ['focusable false', 'ignore true', 'destroy']);
      assert.equal(o.placed.at(-1), 'preview 1');
    } finally {
      o.overlay.stop();
    }
  });
}

test('on a 200% Windows display her line goes to the renderer in points, as the page shows it, and 完成 commits it', () => {
  const o = overlayOn(2, 40);
  o.overlay.begin();
  o.call('resize.onState', 1);
  assert.deepEqual(o.pushed.at(-1), { frame: { x: 350, y: 187.5, width: 60, height: 100 }, scale: 1, ground: 40, minGround: -875 / 6, maxPercent: 200 });
  o.call('resize.setGround', 30);
  assert.deepEqual([o.placed.at(-1), (o.pushed.at(-1) as { ground: number }).ground], ['ground 30', 30]);
  // A third of the visible frame's height in points at most.
  o.call('resize.setGround', 5000);
  assert.ok(Math.abs(Number(o.placed.at(-1)!.split(' ')[1]) - 875 / 6) < 1e-9);
  o.call('resize.act', 'done');
  assert.match(o.placed.at(-1)!, /^commit 1 145\.8/);
  assert.equal(o.overlay.open, false);
});
