// Her annotations' window (src/main/annotation-overlay.ts): there only while she has annotations, clicks through but over
// the close buttons, and an annotation goes when the user closes it or its window goes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { appKitY } from '../src/common/attention.ts';
import { type Annotation, parseAnnotations } from '../src/common/annotations.ts';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { AnnotationOverlayWindow, type GoneReason } from '../src/main/annotation-overlay.ts';
import type { HelperReply } from '../src/main/helper/client.ts';

type Handler = (...args: never[]) => void;

/** A BrowserWindow in miniature: what the overlay calls, recorded; its `contents` handlers go into `handlers`. */
function fakeWindow(calls: string[], handlers: Map<string, Handler>) {
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const win = {
    webContents: { id: 44, isDestroyed: () => false, send: () => {}, on: (name: string, fn: Handler) => handlers.set(name, fn) },
    on: (name: string, fn: Handler) => handlers.set(`win:${name}`, fn),
    isDestroyed: () => false,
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

function overlayWith() {
  const calls: string[] = [];
  const handlers = new Map<string, Handler>();
  let made = 0;
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let cursor = { x: 0, y: 0 };
  const requests: Array<{ op: string; params: unknown }> = [];
  const gone: Array<[string, GoneReason]> = [];
  let windows: unknown[] = [{ window_id: 7, pid: 9, bounds: { x: 300, y: 200, width: 800, height: 600 } }];
  const overlay = new AnnotationOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/annotate',
    makeWindow: () => {
      made += 1;
      return fakeWindow(calls, handlers);
    },
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }),
    fromC3: (b) => b, screens: () => [MAIN], cursor: () => cursor,
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    figure: () => ({ x: 700, y: 300, w: 180, h: 280 }),
    helper: { request: async (op: string, params?: Record<string, unknown>): Promise<HelperReply> => {
      requests.push({ op, params });
      return { ok: true, result: { windows } };
    } },
    helperY: appKitY, mainHeight: () => 900,
    onGone: (id, reason) => gone.push([id, reason]),
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  const emit = (name: string, ...args: unknown[]) => (handlers.get(name) as ((...a: unknown[]) => void) | undefined)?.(...args);
  return { overlay, calls, call, emit, pushed, requests, gone, made: () => made,
    setCursor: (p: { x: number; y: number }) => { cursor = p; }, setWindows: (w: unknown[]) => { windows = w; } };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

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
