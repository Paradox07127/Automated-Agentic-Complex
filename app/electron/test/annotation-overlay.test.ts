// Her annotations' window (src/main/annotation-overlay.ts): there only while she has annotations, clicks through but over
// the close buttons, and an annotation goes when the user closes it or its window goes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { appKitY } from '../src/common/attention.ts';
import { type Annotation, parseAnnotations } from '../src/common/annotations.ts';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { annotationFeed, AnnotationOverlayWindow, type GoneReason } from '../src/main/annotation-overlay.ts';
import type { HelperReply } from '../src/main/helper/client.ts';

type Handler = (...args: never[]) => void;

/** A BrowserWindow in miniature: what the overlay calls, recorded; its `contents` handlers go into `handlers`. */
function fakeWindow(calls: string[], handlers: Map<string, Handler>) {
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const win = {
    webContents: { id: 44, isDestroyed: () => false, send: () => {}, on: (name: string, fn: Handler) => handlers.set(name, fn) },
    on: (name: string, fn: Handler) => handlers.set(`win:${name}`, fn),
    isDestroyed: () => false,
    getMediaSourceId: () => 'window:720:0',
    loadURL: async (url: string) => { calls.push(`load ${url}`); },
    showInactive: () => calls.push('showInactive'),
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
  return win as unknown as BrowserWindow;
}

const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };

const read = (annotations: unknown[]): Annotation[] => parseAnnotations({ annotations }).annotations;
const BOX = read([{ id: 'a1', kind: 'box', rect: { x: 100, y: 125, width: 200, height: 50 } }]);
const ON_WINDOW = read([{ id: 'w1', kind: 'ring', rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 7 }]);

/** `screens`: the displays, MAIN by default; `listed`: windows.list's answer in place of the windows set. */
function overlayWith(o: { screens?: ScreenInfo[]; listed?: () => Promise<HelperReply> } = {}) {
  const calls: string[] = [];
  const handlers = new Map<string, Handler>();
  let made = 0;
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let cursor = { x: 0, y: 0 };
  const requests: Array<{ op: string; params: unknown }> = [];
  const gone: Array<[string, GoneReason]> = [];
  const pressed: string[] = [];
  const presses = new Set<(at: { x: number; y: number }) => void>();
  let windows: unknown[] = [{ window_id: 7, pid: 9, bounds: { x: 300, y: 200, width: 800, height: 600 } }];
  const overlay = new AnnotationOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/annotate',
    makeWindow: () => {
      made += 1;
      return fakeWindow(calls, handlers);
    },
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }),
    fromC3: (b) => b, screens: () => o.screens ?? [MAIN], cursor: () => cursor,
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    figure: () => ({ x: 700, y: 300, w: 180, h: 280 }),
    helper: { request: async (op: string, params?: Record<string, unknown>): Promise<HelperReply> => {
      requests.push({ op, params });
      return o.listed ? o.listed() : { ok: true, result: { windows } };
    } },
    helperY: appKitY, mainHeight: () => 900,
    onGone: (id, reason) => gone.push([id, reason]),
    mouseDowns: (listener) => {
      presses.add(listener);
      return () => { presses.delete(listener); };
    },
    onPressed: (id) => pressed.push(id),
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  const emit = (name: string, ...args: unknown[]) => (handlers.get(name) as ((...a: unknown[]) => void) | undefined)?.(...args);
  /** The user presses at a C3 point (AppKit points, y up from the main display's bottom). */
  const pressAt = (at: { x: number; y: number }) => { for (const l of presses) l(at); };
  return { overlay, calls, call, emit, pushed, requests, gone, pressed, pressAt, listening: () => presses.size, made: () => made,
    setCursor: (p: { x: number; y: number }) => { cursor = p; }, setWindows: (w: unknown[]) => { windows = w; } };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('layout follows visible text and review targets, never treating a note as clickable', () => {
  const o = overlayWith();
  try {
    o.overlay.set([...BOX, ...read([{ id: 'memo', kind: 'note', text: 'note', rect: { x: 32, y: 50, width: 24, height: 30 } }])]);
    o.call('window.setInteractiveRegions', [], [{ x: 14, y: 10, w: 177, h: 32 }]);
    assert.deepEqual(o.overlay.occupied(), [{ x: 14, y: 833, w: 177, h: 32 }, { x: 100, y: 725, w: 200, h: 50 }]);
    o.setCursor({ x: 90, y: 44 });
    o.overlay.tick();
    assert.equal(o.calls.includes('ignore false'), false);
    o.overlay.set(BOX.map(mark => ({ ...mark, fading: true })));
    assert.deepEqual(o.overlay.occupied(), []);
    o.overlay.set([]);
    assert.deepEqual(o.overlay.occupied(), []);
  } finally { o.overlay.stop(); }
});

test('preparing an action stays hidden, reuses the page on first mark and discards an unused page', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith();
  try {
    o.overlay.prepareAction(true);
    o.overlay.prepareAction(true);
    t.mock.timers.tick(1500);
    assert.equal(o.made(), 1);
    assert.equal(o.overlay.open, false);
    assert.equal(o.listening(), 0);
    assert.equal(o.requests.length, 0);
    assert.ok(!o.calls.includes('showInactive'));
    assert.equal(o.overlay.drawingWindow, null);
    o.overlay.set([{ ...BOX[0], text: 'previous title' }]);
    o.overlay.prepareAction(false);
    assert.equal(o.made(), 1);
    assert.ok(o.calls.includes('showInactive'));
    assert.equal(o.listening(), 1);
    o.overlay.set([]);
    o.overlay.prepareAction(true);
    o.call('annotate.onState', 1);
    assert.deepEqual(o.pushed.at(-1), { annotations: [] });
    o.overlay.prepareAction(false);
    assert.equal(o.calls.at(-1), 'destroy');
    assert.equal(o.calls.filter(c => c === 'showInactive').length, 1);
    assert.equal(o.listening(), 0);
  } finally { o.overlay.stop(); }
});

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

test('an empty list makes no window and starts no timer; a list makes one, its clearing destroys it', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith();
  o.overlay.set([]);
  t.mock.timers.tick(5000);
  assert.deepEqual([o.made(), o.calls, o.requests.length, o.overlay.open], [0, [], 0, false]);

  o.overlay.set(BOX);
  assert.equal(o.overlay.open, true);
  assert.deepEqual(o.calls, ['focusable false', 'load agentic-complex-ui://app/stack.html#/annotate', 'bounds 0,25 1440x875',
    'showInactive']);
  o.call('annotate.onState', 1);
  // Global y 125 down from the main display's top is page y 100 below the 25 pt menu bar.
  assert.deepEqual(o.pushed, [{ annotations: [{ id: 'a1', kind: 'box', rect: { x: 100, y: 100, width: 200, height: 50 }, drawMs: 300 }] }]);
  // None hangs on a window: no windows.list.
  t.mock.timers.tick(1000);
  assert.equal(o.requests.length, 0);

  o.overlay.set([]);
  assert.deepEqual([o.overlay.open, o.calls.at(-1)], [false, 'destroy']);
  const after = o.calls.length;
  t.mock.timers.tick(5000);
  assert.equal(o.calls.length, after, 'no pointer poll left');
  o.overlay.set(BOX);
  assert.equal(o.made(), 2);
  o.overlay.stop();
  assert.equal(o.overlay.open, false);
});

test('a style goes to the page with its list as it came; a list without one has none', () => {
  const o = overlayWith();
  const ink = { stroke: 'ink' as const, color: '#1c1a17' };
  o.overlay.set(BOX, ink);
  o.call('annotate.onState', 1);
  const box = { id: 'a1', kind: 'box', rect: { x: 100, y: 100, width: 200, height: 50 }, drawMs: 300 };
  assert.deepEqual(o.pushed, [{ annotations: [box], style: ink }]);
  o.overlay.set(BOX);
  assert.deepEqual(o.pushed.at(-1), { annotations: [box] });
  o.overlay.stop();
});

test('a pointer without `from` flies from the top half of her figure', () => {
  const o = overlayWith();
  o.overlay.set(read([{ id: 'p1', kind: 'pointer', rect: { x: 100, y: 125, width: 200, height: 50 } }]));
  o.call('annotate.onState', 1);
  // Her figure 700,300 180×280 in AppKit points is 320 down from the top: its top half's center 790,390 global, page y 365.
  assert.deepEqual(o.pushed, [{ annotations: [{ id: 'p1', kind: 'pointer', rect: { x: 100, y: 100, width: 200, height: 50 },
    from: { x: 790, y: 365 }, drawMs: 300 }] }]);
  o.overlay.stop();
});

test('only the close buttons the page reports take the pointer', () => {
  const o = overlayWith();
  o.overlay.set(BOX);
  o.call('window.setInteractiveRegions', [{ x: 290, y: 90, width: 24, height: 24 }]);
  // The window's DIP bounds start at y 25.
  o.setCursor({ x: 300, y: 125 });
  o.overlay.tick();
  assert.equal(o.calls.at(-1), 'ignore false');
  o.setCursor({ x: 150, y: 140 });
  o.overlay.tick();
  assert.equal(o.calls.at(-1), 'ignore true');
  o.overlay.stop();
});

test('a press inside a box is told to agentd once, one outside none, and the click still goes through', () => {
  const o = overlayWith();
  assert.equal(o.listening(), 0);
  o.overlay.set(BOX);
  assert.equal(o.listening(), 1);
  // Global 150,150 (y down) is AppKit y 750.
  o.pressAt({ x: 150, y: 750 });
  assert.deepEqual(o.pressed, ['a1']);
  o.pressAt({ x: 50, y: 750 });
  o.pressAt({ x: 150, y: 700 });
  assert.deepEqual(o.pressed, ['a1']);
  o.call('window.setInteractiveRegions', [{ x: 290, y: 90, width: 24, height: 24 }]);
  o.setCursor({ x: 150, y: 140 });
  o.overlay.tick();
  // Over the box but not its close button the window never stops ignoring the mouse, and the press ended nothing.
  assert.deepEqual([o.calls.filter((c) => c.startsWith('ignore')), o.overlay.open, o.gone], [[], true, []]);
  o.overlay.set([]);
  assert.equal(o.listening(), 0);
});

test('a box on a window takes presses once its window is read', async () => {
  const o = overlayWith();
  o.overlay.set(read([{ id: 'w2', kind: 'box', rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 7 }]));
  // Global 320,230: inside once window 7 at 300,200 is read.
  o.pressAt({ x: 320, y: 670 });
  assert.deepEqual(o.pressed, []);
  await o.overlay.readWindows();
  o.pressAt({ x: 320, y: 670 });
  assert.deepEqual(o.pressed, ['w2']);
  o.overlay.stop();
  assert.equal(o.listening(), 0);
});

test('closing one takes it off the list and tells agentd `user`; the last one takes the window', () => {
  const o = overlayWith();
  o.overlay.set([...BOX, ...read([{ id: 'a2', kind: 'label', rect: { x: 0, y: 25, width: 10, height: 10 }, text: '这里' }])]);
  o.call('annotate.onState', 1);
  assert.equal(o.call('annotate.dismiss', 'a1'), null);
  assert.deepEqual(o.gone, [['a1', 'user']]);
  assert.deepEqual((o.pushed.at(-1) as { annotations: Array<{ id: string }> }).annotations.map((a) => a.id), ['a2']);
  assert.throws(() => o.call('annotate.dismiss', 3), /invalid_args/);
  o.call('annotate.dismiss', 'a2');
  assert.deepEqual([o.overlay.open, o.calls.at(-1), o.gone.at(-1)], [false, 'destroy', ['a2', 'user']]);
});

test('an annotation on a window follows it on the windows.list poll and goes with it', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith();
  o.overlay.set(ON_WINDOW);
  o.call('annotate.onState', 1);
  await settle();
  assert.deepEqual(o.requests, [{ op: 'windows.list', params: { layer0_only: true, include_titles: false } }]);
  const at = (i: number) => (o.pushed[i] as { annotations: Array<{ rect: unknown }> }).annotations.map((a) => a.rect);
  // Not shown before its window is read, then 310,220 global.
  assert.deepEqual(at(0), []);
  assert.deepEqual(at(1), [{ x: 310, y: 195, width: 100, height: 40 }]);
  o.setWindows([{ window_id: 7, pid: 9, bounds: { x: 500, y: 300, width: 800, height: 600 } }]);
  t.mock.timers.tick(250);
  await settle();
  assert.deepEqual(at(2), [{ x: 510, y: 295, width: 100, height: 40 }]);
  o.setWindows([]);
  t.mock.timers.tick(250);
  await settle();
  assert.deepEqual([o.gone, o.overlay.open, o.calls.at(-1)], [[['w1', 'window_gone']], false, 'destroy']);
  const asked = o.requests.length;
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(o.requests.length, asked, 'the poll ends with the last annotation on a window');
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

test('a press on a close button over its box is the button\'s: agentd is not told of the box', () => {
  const o = overlayWith();
  o.overlay.set(BOX);
  o.call('window.setInteractiveRegions', [{ x: 290, y: 90, width: 24, height: 24 }]);
  // Page 295,105 is global 295,130 (AppKit y 770): inside the box and its close button.
  o.pressAt({ x: 295, y: 770 });
  assert.deepEqual(o.pressed, []);
  o.pressAt({ x: 150, y: 750 });
  assert.deepEqual(o.pressed, ['a1']);
  o.overlay.stop();
});

/** A display right of the main one, its top 180 points above the main display's. */
const RIGHT: ScreenInfo = { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1080 } };
const rects = (state: unknown) => (state as { annotations: Array<{ rect: unknown }> }).annotations.map((a) => a.rect);
const lastBounds = (calls: string[]) => calls.filter((c) => c.startsWith('bounds')).at(-1);

test('the overlay is on the display of what it annotates, not hers, and follows a window to another display', async () => {
  const global = overlayWith({ screens: [MAIN, RIGHT] });
  global.overlay.set(read([{ id: 'r1', kind: 'box', rect: { x: 1600, y: 100, width: 200, height: 50 } }]));
  assert.equal(lastBounds(global.calls), 'bounds 1440,-180 1920x1080');
  global.call('annotate.onState', 1);
  assert.deepEqual(rects(global.pushed.at(-1)), [{ x: 160, y: 280, width: 200, height: 50 }]);
  global.overlay.stop();

  const o = overlayWith({ screens: [MAIN, RIGHT] });
  o.overlay.set(ON_WINDOW);
  await o.overlay.readWindows();
  assert.equal(lastBounds(o.calls), 'bounds 0,25 1440x875');
  o.setWindows([{ window_id: 7, pid: 9, bounds: { x: 1600, y: 100, width: 800, height: 600 } }]);
  await o.overlay.readWindows();
  assert.equal(lastBounds(o.calls), 'bounds 1440,-180 1920x1080');
  o.call('annotate.onState', 1);
  assert.deepEqual(rects(o.pushed.at(-1)), [{ x: 170, y: 300, width: 100, height: 40 }]);
  o.overlay.stop();
});

test('a windows.list answer that comes after the list was replaced is not applied to the new list', async () => {
  let answer: (r: HelperReply) => void = () => {};
  const o = overlayWith({ listed: () => new Promise((resolve) => { answer = resolve; }) });
  o.overlay.set(ON_WINDOW);
  o.overlay.set(read([{ id: 'w8', kind: 'ring', rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 8 }]));
  answer({ ok: true, result: { windows: [{ window_id: 7, pid: 9, bounds: { x: 300, y: 200, width: 800, height: 600 } }] } });
  await settle();
  assert.deepEqual([o.gone, o.overlay.open], [[], true]);
  o.overlay.stop();
});

test('the windows.list poll ends with the last annotation on a window, though one on no window stays', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith();
  o.overlay.set([...BOX, ...ON_WINDOW]);
  await settle();
  o.call('annotate.dismiss', 'w1');
  const asked = o.requests.length;
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual([o.requests.length, o.overlay.open], [asked, true]);
  o.overlay.stop();
});

test('the feed\'s annotations reach the overlay and pointing only while she is shown; a gap or reset clears both', () => {
  let hidden = false;
  const o = overlayWith(), pointed: number[][] = [], logs: string[] = [];
  const feed = annotationFeed({ hidden: () => hidden, overlay: () => o.overlay, point: (ids) => pointed.push(ids), log: (l) => logs.push(l) });
  const annotations = (list: unknown[]) => feed.receive({ event: 'annotations', id: null, data: JSON.stringify({ annotations: list }) });
  annotations([{ id: 'w1', kind: 'ring', rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 7 }]);
  assert.deepEqual([o.overlay.open, pointed], [true, [[7]]]);
  for (const event of ['gap', 'reset']) {
    annotations([{ id: 'w1', kind: 'ring', rect: { x: 10, y: 20, width: 100, height: 40 }, window_id: 7 }]);
    feed.receive({ event, id: null, data: '{}' });
    assert.deepEqual([o.overlay.open, pointed.at(-1)], [false, []], event);
  }
  hidden = true;
  const made = o.made();
  annotations([{ id: 'a1', kind: 'box', rect: { x: 100, y: 125, width: 200, height: 50 }, window_id: 7 }]);
  assert.deepEqual([o.overlay.open, o.made(), pointed.at(-1), o.listening()], [false, made, [], 0]);
  hidden = false;
  annotations([{ id: 'a1', kind: 'box', rect: { x: 100, y: 125, width: 200, height: 50 } }]);
  feed.clear();
  assert.deepEqual([o.overlay.open, pointed.at(-1)], [false, []]);
});
