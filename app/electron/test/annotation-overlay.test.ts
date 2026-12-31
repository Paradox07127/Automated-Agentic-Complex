// Her annotations' window (src/main/annotation-overlay.ts): text stays out of captures, and an annotation follows its window and goes with it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY } from '../src/common/attention.ts';
import { type Annotation, type FeedAnnotations, readAnnotations } from '../src/common/annotations.ts';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { AnnotationOverlayWindow, type GoneReason } from '../src/main/annotation-overlay.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { fakeWindow } from './fake-window.ts';
import { settle } from './wait.ts';

const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };

/** A display right of the main one, its top 180 points above the main display's. */
const RIGHT: ScreenInfo = { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1080 } };

const read = (annotations: FeedAnnotations['annotations']): Annotation[] => readAnnotations({ annotations }).annotations;
const BOX = read([{ id: 'a1', kind: 'box', rect: { x: 100, y: 125, width: 200, height: 50 } }]);
const ON_WINDOW = read([{ id: 'w1', kind: 'ring', rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 7 }]);

function overlayWith(screens: ScreenInfo[] = [MAIN], scale = () => 1) {
  const { win, calls, emit } = fakeWindow(44);
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const gone: Array<[string, GoneReason]> = [], acting: unknown[][] = [];
  let windows: unknown[] = [{ window_id: 7, pid: 9, bounds: { x: 300, y: 200, width: 800, height: 600 } }];
  const overlay = new AnnotationOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/annotate',
    makeWindow: () => win,
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x / scale(), y: (900 - r.y - r.h) / scale(), width: r.w / scale(), height: r.h / scale() }),
    fromC3: (b) => b, screens: () => screens, cursor: () => ({ x: 0, y: 0 }),
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    figure: () => ({ x: 700, y: 300, w: 180, h: 280 }),
    helper: { request: async (): Promise<FakeAnswer> => ({ ok: true, result: { windows } }) },
    helperY: appKitY, mainHeight: () => 900,
    onGone: (id, reason) => gone.push([id, reason]),
    mouseDowns: () => () => {},
    onPressed: () => {}, acting: (targets) => acting.push(targets),
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  return { overlay, calls, call, emit, pushed, gone, acting, win, setWindows: (w: unknown[]) => { windows = w; } };
}

test('a label stays private while it may still be on the compositor, even after replacement', () => {
  const { overlay } = overlayWith();
  try {
    overlay.set(BOX);
    assert.equal(overlay.drawingWindow, 720);
    overlay.set([{ ...BOX[0], text: 'local control title' }]);
    assert.equal(overlay.drawingWindow, null);
    overlay.set(BOX);
    assert.equal(overlay.drawingWindow, null);
    overlay.set([]);
    assert.equal(overlay.drawingWindow, null);
    overlay.set(BOX);
    assert.equal(overlay.drawingWindow, 720);
  } finally { overlay.stop(); }
});

test('while she acts one window serves every step, hears no pointer until its first mark, stays out of her pictures between them and takes no click', (t) => {
  const o = overlayWith();
  t.after(() => o.overlay.stop());
  const destroyed = () => o.calls.filter((c) => c === 'destroy').length;
  o.overlay.prepareAction(true);
  // What its page reports as it loads, and a step of hers before the first mark.
  o.call('window.setInteractiveRegions', []);
  o.overlay.setClicksAgain();
  assert.deepEqual(o.calls.filter((c) => c.endsWith('forward')), []);
  o.overlay.set(BOX);
  assert.equal(o.calls.at(-1), 'ignore true forward');
  o.call('window.setInteractiveRegions', [{ x: 0, y: -50, width: 50, height: 100 }]);
  assert.equal(o.calls.filter((c) => c.startsWith('ignore')).at(-1), 'ignore false');
  o.overlay.set([]);
  assert.equal(o.calls.filter((c) => c.startsWith('ignore')).at(-1), 'ignore true forward');
  assert.equal(o.overlay.drawingWindow, 720);
  assert.deepEqual(o.overlay.occupied(), []);
  o.overlay.set(BOX);
  assert.equal(destroyed(), 0);
  o.overlay.set([]);
  o.overlay.prepareAction(false);
  assert.equal(destroyed(), 1);
  assert.equal(o.overlay.drawingWindow, null);
  // One that showed text goes at once: the compositor may still hold it.
  o.overlay.prepareAction(true);
  o.overlay.set([{ ...BOX[0], text: 'title' }]);
  o.overlay.set([]);
  assert.equal(destroyed(), 2);
});

const rects = (state: unknown) => (state as { annotations: Array<{ rect: unknown }> }).annotations.map((a) => a.rect);

test('an annotation on a window follows it, also to another display, and goes with it', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith([MAIN, RIGHT]);
  o.overlay.set(ON_WINDOW);
  o.call('annotate.onState', 1);
  assert.deepEqual(rects(o.pushed.at(-1)), [], 'not shown before its window is read');
  await settle();
  assert.deepEqual(rects(o.pushed.at(-1)), [{ x: 310, y: 195, width: 100, height: 40 }]);
  o.setWindows([{ window_id: 7, pid: 9, bounds: { x: 1600, y: 100, width: 800, height: 600 } }]);
  t.mock.timers.tick(250);
  await settle();
  assert.equal(o.calls.filter((c) => c.startsWith('bounds')).at(-1), 'bounds 1440,-180 1920x1080');
  assert.deepEqual(rects(o.pushed.at(-1)), [{ x: 170, y: 300, width: 100, height: 40 }]);
  o.setWindows([]);
  t.mock.timers.tick(250);
  await settle();
  assert.deepEqual([o.gone, o.overlay.open, o.calls.at(-1)], [[['w1', 'window_gone']], false, 'destroy']);
});

test('the same display can change its work area and scale while a mark is up', () => {
  let scale = 1;
  const screens = [MAIN], o = overlayWith(screens, () => scale);
  try {
    o.overlay.set(BOX);
    o.call('annotate.onState', 1);
    screens[0] = { ...MAIN, visibleFrame: { x: 80, y: 0, w: 1360, h: 860 } };
    o.overlay.set(BOX);
    assert.deepEqual(o.win.getBounds(), { x: 80, y: 40, width: 1360, height: 860 });
    scale = 2;
    o.overlay.set(BOX);
    assert.deepEqual(o.win.getBounds(), { x: 40, y: 20, width: 680, height: 430 });
    assert.deepEqual(rects(o.pushed.at(-1)), [{ x: 10, y: 42.5, width: 100, height: 25 }]);
  } finally { o.overlay.stop(); }
});

test('a page that is gone or hung takes every annotation down and tells agentd `overlay_lost`', () => {
  const two = [...BOX, ...ON_WINDOW];
  for (const event of ['render-process-gone', 'unresponsive']) {
    const o = overlayWith();
    o.overlay.set(two);
    o.emit(event);
    assert.deepEqual([o.overlay.open, o.calls.at(-1), o.gone], [false, 'destroy', [['a1', 'overlay_lost'], ['w1', 'overlay_lost']]], event);
  }
});

test('it tells which controls her step is on, and that there are none once the step is over', () => {
  const { overlay, acting } = overlayWith();
  try {
    overlay.set([{ ...BOX[0]!, act: true }]);
    assert.deepEqual(acting.at(-1), [{ x: BOX[0]!.rect.x, y: BOX[0]!.rect.y, width: BOX[0]!.rect.w, height: BOX[0]!.rect.h }]);
    overlay.set([{ ...BOX[0]!, act: true, fading: true }]);
    assert.deepEqual(acting.at(-1), []);
    overlay.set(BOX);
    assert.deepEqual(acting.at(-1), [], 'a mark that only explains moves nothing');
  } finally { overlay.stop(); }
});
