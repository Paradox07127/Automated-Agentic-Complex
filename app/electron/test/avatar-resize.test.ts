// 调整大小's resize mode (src/common/avatar-resize.ts), where it starts, and its window
// (src/main/placement/resize-overlay.ts) over a fake BrowserWindow, a fake placement and fake presses.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { ResizeMode, resizeStart } from '../src/common/avatar-resize.ts';
import { PageSession } from '../src/common/page.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';
import { ResizeOverlayWindow } from '../src/main/placement/resize-overlay.ts';

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
/** Her size at 100 % and her frame at `scale`, y up. */
const base = { w: 120, h: 200 };
const frame = (scale: number, x = 700, y = 300): Rect => ({ x, y, w: base.w * scale, h: base.h * scale });
const foot = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y });

function mode(f: Rect, scale: number, ground = 0, visibleHeight = 875) {
  const changes: number[] = [], grounds: number[] = [], commits: [number, number][] = [];
  let finished = 0;
  const m = new ResizeMode(f, scale, ground, visibleHeight, { onScaleChange: (s) => changes.push(s),
    onGroundChange: (g) => grounds.push(g), onCommit: (s, _f, g) => commits.push([s, g]), onFinish: () => { finished += 1; } });
  return { m, changes, grounds, commits, finished: () => finished };
}

test('resize: 完成 commits once and finishes, cancel puts scale, frame and ground back, restore goes to 100 % on the same foot', () => {
  const done = mode(frame(1), 1, 10);
  done.m.set(1.5);
  done.m.setGround(64);
  done.m.done();
  done.m.done();
  done.m.set(1.2);
  assert.deepEqual([done.commits, done.m.phase, done.finished()], [[[1.5, 64]], 'committed', 1]);

  const start = frame(0.8);
  const cancel = mode(start, 0.8, 30);
  cancel.m.set(2);
  cancel.m.setGround(90);
  cancel.m.cancel();
  assert.deepEqual([cancel.m.scale, cancel.m.frame, cancel.m.ground, cancel.m.phase], [0.8, start, 30, 'cancelled']);
  assert.deepEqual([cancel.changes, cancel.grounds, cancel.commits, cancel.finished()], [[2, 0.8], [90, 30], [], 1]);
  const still = mode(start, 0.8, 30);
  still.m.cancel();
  assert.deepEqual([still.changes, still.grounds, still.finished()], [[], [], 1], 'a cancel without a change sends nothing');

  const restore = mode(frame(2), 2, 50);
  const at = foot(restore.m.frame);
  restore.m.restoreDefault();
  assert.deepEqual([restore.m.scale, restore.m.ground, restore.m.phase], [1, 0, 'editing']);
  assert.deepEqual(foot(restore.m.frame), at);
  assert.deepEqual([restore.m.frame.w, restore.m.frame.h], [base.w, base.h]);
});

test('resize: her line goes down at most half of her at her size, so she never leaves the screen', () => {
  const small = mode(frame(0.5), 0.5);
  small.m.setGround(-5000);
  assert.deepEqual([small.m.ground, small.m.groundMin], [-160, -160]);
  const shrunk = mode(frame(1), 1);
  shrunk.m.setGround(-5000);
  near(shrunk.m.ground, -875 / 3);
  shrunk.m.set(0.5);
  assert.deepEqual([shrunk.m.ground, shrunk.grounds.at(-1)], [-160, -160], 'a smaller size brings the line up with it');
});

const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };

type Handler = (...args: never[]) => void;

/** A BrowserWindow in miniature: what the overlay calls, recorded; `contents` events fire through `emit`. */
function fakeWindow() {
  const calls: string[] = [];
  const handlers = new Map<string, Handler>();
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const win = {
    webContents: { id: 42, isDestroyed: () => false, send: () => {}, on: (name: string, fn: Handler) => handlers.set(name, fn) },
    on: (name: string, fn: Handler) => handlers.set(`win:${name}`, fn),
    isDestroyed: () => false,
    loadURL: async (url: string) => { calls.push(`load ${url}`); },
    showInactive: () => calls.push('showInactive'),
    hide: () => calls.push('hide'),
    focus: () => calls.push('focus'),
    setFocusable: (on: boolean) => calls.push(`focusable ${on}`),
    setIgnoreMouseEvents: (on: boolean) => calls.push(`ignore ${on}`),
    getBounds: () => bounds,
    setBounds: (b: typeof bounds) => {
      bounds = b;
      calls.push(`bounds ${b.x},${b.y} ${b.width}x${b.height}`);
    },
    destroy: () => calls.push('destroy'),
  };
  const emit = (name: string, ...args: unknown[]) => (handlers.get(name) as ((...a: unknown[]) => void) | undefined)?.(...args);
  return { win: win as unknown as BrowserWindow, calls, emit };
}

type Start = (NonNullable<ReturnType<typeof resizeStart>> & { ground: number }) | null;

function overlayWith(start: Start = { frame: frame(1), scale: 1, visible: MAIN.visibleFrame, ground: 0 },
  o: { toDip?: (r: Rect) => { x: number; y: number; width: number; height: number } } = {}) {
  const { win, calls, emit } = fakeWindow();
  const placed: string[] = [];
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let cursor = { x: 0, y: 0 };
  const listeners = new Set<(at: { x: number; y: number }) => void>();
  let made = 0;
  let follow: ((foot: { x: number; y: number }) => void) | null = null;
  const overlay = new ResizeOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/resize',
    makeWindow: () => {
      made += 1;
      return win;
    },
    // Main screen 900 high, y down.
    toDip: o.toDip ?? ((r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h })),
    fromC3: (b) => b, cursor: () => cursor,
    presses: (l) => {
      listeners.add(l);
      return () => { listeners.delete(l); };
    },
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    target: {
      resizeStart: () => start,
      resizePreview: (s) => placed.push(`preview ${s}`),
      resizeGround: (g) => placed.push(`ground ${g}`),
      resizeCommit: (s, g) => placed.push(`commit ${s} ${g}`),
      followResize: (l) => { follow = l; },
    },
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  const press = (at: { x: number; y: number }) => { for (const l of [...listeners]) l(at); };
  return { overlay, calls, emit, placed, call, pushed, press, listeners, made: () => made,
    setCursor: (p: { x: number; y: number }) => { cursor = p; }, follow: () => follow };
}

test('begin covers her screen\'s visible frame without taking the front app; the page sets her size and line and 完成 commits', () => {
  const o = overlayWith({ frame: frame(1), scale: 1, visible: MAIN.visibleFrame, ground: 24 });
  assert.equal(o.overlay.open, false);
  assert.equal(o.overlay.begin(), true);
  assert.equal(o.overlay.open, true);
  assert.deepEqual(o.calls, ['focusable false', 'load agentic-complex-ui://app/stack.html#/resize', 'bounds 0,25 1440x875', 'showInactive']);
  o.call('resize.onState', 1);
  // Her frame in the page: top-left of the visible frame, y down.
  assert.deepEqual(o.pushed, [{ frame: { x: 700, y: 375, width: 120, height: 200 }, scale: 1, ground: 24, minGround: -875 / 3, maxPercent: 200 }]);
  // 150 % about her foot's midpoint.
  assert.equal(o.call('resize.set', 1.5), null);
  assert.deepEqual(o.placed, ['preview 1.5']);
  assert.deepEqual(o.pushed.at(-1), { frame: { x: 670, y: 275, width: 180, height: 300 }, scale: 1.5, ground: 24, minGround: -875 / 3, maxPercent: 200 });
  // 调整大小 again while it is open keeps the edit.
  assert.equal(o.overlay.begin(), true);
  assert.equal(o.call('resize.setGround', 64), null);
  assert.deepEqual(o.placed.at(-1), 'ground 64');
  assert.deepEqual(o.pushed.at(-1), { frame: { x: 670, y: 275, width: 180, height: 300 }, scale: 1.5, ground: 64, minGround: -875 / 3, maxPercent: 200 });
  o.call('resize.setGround', 5000);
  near(Number(o.placed.at(-1)!.split(' ')[1]), 875 / 3);
  o.call('resize.act', 'restoreDefault');
  assert.deepEqual(o.placed.slice(-2), ['preview 1', 'ground 0']);
  for (const [op, arg] of [['resize.act', 'zoom'], ['resize.set', 'x'], ['resize.set', Infinity], ['resize.setGround', null]] as const) {
    assert.throws(() => o.call(op, arg), /invalid_args/, `${op} ${String(arg)}`);
  }
  o.call('resize.act', 'done');
  assert.deepEqual(o.placed.at(-1), 'commit 1 0');
  assert.equal(o.overlay.open, false);
  assert.equal(o.calls.at(-1), 'destroy');
  assert.equal(o.listeners.size, 0);
  assert.throws(() => o.call('resize.set', 1), /failed/);
  // The next 调整大小 creates a fresh window since end() destroyed the transient overlay.
  assert.equal(o.overlay.begin(), true);
  assert.equal(o.made(), 2);
  o.overlay.stop();
  assert.equal(o.overlay.open, false);
});

test('resize keys and clicks: Esc cancels back to the entry, Return is left to the page, a press outside cancels', () => {
  const o = overlayWith();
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
    const o = overlayWith();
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

for (const k of [2, 1.5]) {
  test(`on a ${k * 100}% display (Windows placement units are pixels), the line goes to the renderer in points, as the page shows it`, () => {
    const o = overlayWith({ frame: frame(1), scale: 1, visible: MAIN.visibleFrame, ground: 40 }, {
      toDip: (r) => ({ x: r.x / k, y: (900 * k - (r.y + r.h)) / k, width: r.w / k, height: r.h / k }),
    });
    try {
      assert.equal(o.overlay.begin(), true);
      o.call('resize.onState', 1);
      if (k === 2) assert.deepEqual(o.pushed.at(-1), { frame: { x: 350, y: 187.5, width: 60, height: 100 }, scale: 1, ground: 40, minGround: -875 / 6, maxPercent: 200 });
      assert.equal((o.pushed.at(-1) as { ground: number }).ground, 40);
      o.call('resize.setGround', 30);
      assert.equal(o.placed.at(-1), 'ground 30');
      assert.equal((o.pushed.at(-1) as { ground: number }).ground, 30);
      // A third of the visible frame's height in points at most.
      o.call('resize.setGround', 5000);
      near(Number(o.placed.at(-1)!.split(' ')[1]), 875 / k / 3);
    } finally {
      o.overlay.stop();
    }
  });
}
