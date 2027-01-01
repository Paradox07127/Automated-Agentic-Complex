// Her annotations' window (src/main/annotation-overlay.ts): text stays out of captures, and an annotation follows its window and goes with it.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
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

const OWN = 5;
/** The window ON_WINDOW hangs on: its mark is at 310,220, 100x40. */
const UNDER = { window_id: 7, pid: 9, bounds: { x: 300, y: 200, width: 800, height: 600 } };
const front = (x: number, width: number, pid = 11) => ({ window_id: 8, pid, bounds: { x, y: 100, width, height: 400 } });

function overlayWith(screens: ScreenInfo[] = [MAIN], scale = () => 1) {
  const { win, calls, emit } = fakeWindow(44);
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const gone: Array<[string, GoneReason]> = [], acting: unknown[][] = [], pressed: string[] = [];
  let press: (at: { x: number; y: number }) => void = () => {};
  let windows: unknown[] = [UNDER];
  const watches: unknown[] = [];
  const overlay = new AnnotationOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/annotate',
    makeWindow: () => win,
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x / scale(), y: (900 - r.y - r.h) / scale(), width: r.w / scale(), height: r.h / scale() }),
    fromC3: (b) => b, screens: () => screens, cursor: () => ({ x: 0, y: 0 }),
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    figure: () => ({ x: 700, y: 300, w: 180, h: 280 }),
    helper: { request: async (op, params, _signal, watcher): Promise<FakeAnswer> => {
      if (op === 'input.watch') watches.push([watcher, params?.enabled]);
      return { ok: true, result: { windows } };
    } },
    helperY: appKitY, mainHeight: () => 900, ownPids: () => [OWN],
    onGone: (id, reason) => gone.push([id, reason]),
    mouseDowns: (listener) => {
      press = listener;
      return () => {};
    },
    onPressed: (id) => pressed.push(id), acting: (targets) => acting.push(targets),
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  return { overlay, calls, call, emit, pushed, gone, acting, win, watches, pressed, press: (at: { x: number; y: number }) => press(at), setWindows: (w: unknown[]) => { windows = w; },
    /** The user scrolls that window; null: none is under the pointer. */
    scroll: (windowId: number | null, own = false) =>
      overlay.event('input.activity', { kind: 'scroll', own, ...(windowId !== null && { window_id: windowId }) }) };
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

const ids = (state: unknown) => (state as { annotations: Array<{ id: string }> }).annotations.map((a) => a.id);

/** What the page shows with each of `steps` in front of the window, one poll apart. */
async function shownUnder(t: TestContext, o: ReturnType<typeof overlayWith>, steps: unknown[][]): Promise<string[][]> {
  const seen: string[][] = [];
  for (const windows of steps) {
    o.setWindows(windows);
    t.mock.timers.tick(250);
    await settle();
    seen.push(ids(o.pushed.at(-1)));
  }
  return seen;
}

test('a mark under a window in front is hidden until the place is free, and agentd hears nothing of it', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith();
  t.after(() => o.overlay.stop());
  o.overlay.set(read([{ id: 'w1', kind: 'box', rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 7 },
    { id: 'step', kind: 'pointer', act: true, rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 7 }]));
  o.call('annotate.onState', 1);
  await settle();
  const shown = ['w1', 'step'], hidden = ['step'];
  assert.deepEqual(await shownUnder(t, o, [
    [front(0, 1000), UNDER], [UNDER], [UNDER, front(0, 1000)],
    // A small overlap, then more than half, then its edge wavers about the half.
    [front(0, 330), UNDER], [front(0, 375), UNDER], [front(0, 350), UNDER], [front(0, 330), UNDER],
    [front(0, 1000, OWN), UNDER], [{ ...front(0, 1000), layer: 25 }, UNDER], [{ ...front(0, 1000), alpha: 0 }, UNDER],
  ]), [hidden, shown, shown, shown, hidden, hidden, shown, shown, shown, shown]);
  assert.deepEqual([o.gone, o.overlay.open], [[], true]);
});

test('a press on the window in front of a box is not a press in the box', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith();
  t.after(() => o.overlay.stop());
  o.overlay.set([{ ...ON_WINDOW[0]!, kind: 'box' }]);
  o.call('annotate.onState', 1);
  await settle();
  o.press({ x: 320, y: 670 });
  assert.deepEqual(o.pressed, ['w1']);
  // All of the box, then a part of it too small to hide it.
  for (const width of [1000, 330]) {
    await shownUnder(t, o, [[front(0, width), UNDER]]);
    o.press({ x: 320, y: 670 });
    assert.deepEqual(o.pressed, ['w1'], `${width}`);
  }
  o.press({ x: 340, y: 670 });
  assert.deepEqual(o.pressed, ['w1', 'w1']);
});

test('a note goes by where its text stands, also while it is hidden and the page measures none', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith();
  t.after(() => o.overlay.stop());
  o.overlay.set([{ ...ON_WINDOW[0]!, kind: 'note', text: 'Here' }]);
  o.call('annotate.onState', 1);
  await settle();
  // The page put the text right of the place it is about: at 600 on the screen.
  o.call('window.setInteractiveRegions', [], [{ id: 'w1', x: 600, y: 195, w: 200, h: 60 }]);
  assert.deepEqual(await shownUnder(t, o, [[front(0, 500), UNDER], [front(580, 300), UNDER]]), [['w1'], []]);
  o.call('window.setInteractiveRegions', [], []);
  assert.deepEqual(o.overlay.occupied(), []);
  // The window moves 200 to the left with the text, out from under the other one.
  assert.deepEqual(await shownUnder(t, o, [[front(580, 300), UNDER], [front(780, 300), UNDER],
    [front(580, 300), { ...UNDER, bounds: { ...UNDER.bounds, x: 60 } }]]), [[], ['w1'], ['w1']]);
});

test('a scroll in its window takes down what she wrote there, and nothing else', async () => {
  const other = { window_id: 6, pid: 12, bounds: { x: 0, y: 200, width: 300, height: 600 } };
  const list = [...read([{ id: 'step', kind: 'box', act: true, rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 7 },
    { id: 'far', kind: 'note', text: 'There', rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 6 }]), ...BOX, ...ON_WINDOW];
  const up = async () => {
    const o = overlayWith();
    o.setWindows([UNDER, other]);
    o.overlay.set(list);
    o.call('annotate.onState', 1);
    await settle();
    return o;
  };
  const o = await up();
  try {
    // 30 is an open menu or another app's floating panel over window 7: `windows.list` leaves it out.
    o.scroll(30);
    o.scroll(null);
    o.scroll(7, true);
    assert.deepEqual(o.gone, [], 'a window over it, none, our own');
    o.scroll(7);
    assert.deepEqual([o.gone, ids(o.pushed.at(-1))], [[['w1', 'window_gone']], ['step', 'far', 'a1']]);
    // agentd sent this list before it heard of the scroll.
    o.overlay.set(list);
    assert.deepEqual([o.gone.length, ids(o.pushed.at(-1))], [1, ['step', 'far', 'a1']]);
  } finally { o.overlay.stop(); }
  const hers = await up();
  try {
    hers.overlay.scrolled(30);
    assert.deepEqual(hers.gone, []);
    hers.overlay.scrolled(7);
    assert.deepEqual(hers.gone, [['w1', 'window_gone']]);
  } finally { hers.overlay.stop(); }
});

test('it hears the user scroll only while something she wrote hangs on a window', async (t) => {
  const o = overlayWith();
  t.after(() => o.overlay.stop());
  o.overlay.set(BOX);
  o.overlay.set([{ ...ON_WINDOW[0]!, act: true }]);
  assert.deepEqual(o.watches, []);
  o.overlay.set(ON_WINDOW);
  o.overlay.set([...ON_WINDOW, ...BOX]);
  assert.deepEqual(o.watches, [['annotate', true]]);
  o.overlay.set(BOX);
  assert.deepEqual(o.watches.slice(1), [['annotate', false]]);
  o.overlay.set(ON_WINDOW);
  o.overlay.stop();
  assert.deepEqual(o.watches.slice(2), [['annotate', true], ['annotate', false]]);
  await settle();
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
    overlay.set(read([{ id: 'd1', kind: 'arrow', rect: { x: 599, y: 319, width: 2, height: 2 }, from: { x: 200, y: 120 }, act: true }]));
    assert.deepEqual(acting.at(-1), [{ x: 599, y: 319, width: 2, height: 2 }, { x: 199, y: 119, width: 2, height: 2 }], 'a drag presses at its start');
  } finally { overlay.stop(); }
});
