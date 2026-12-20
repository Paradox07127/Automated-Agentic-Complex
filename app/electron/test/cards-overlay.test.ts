// 桌面打牌's window (src/main/cards-overlay.ts): up from start() to close() over the display under her foot, clicks through but
// over the keys the page reports; only close() or a lost page takes it down.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { CardsOverlayWindow } from '../src/main/cards-overlay.ts';

type Handler = (...args: never[]) => void;

function fakeWindow(calls: string[], handlers: Map<string, Handler>) {
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const win = {
    webContents: { id: 51, isDestroyed: () => false, send: () => {}, on: (name: string, fn: Handler) => handlers.set(name, fn) },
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
const SIDE: ScreenInfo = { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1050 } };

function overlayWith(at: { x: number; y: number; w: number; h: number } | null) {
  let figure = at;
  const calls: string[] = [];
  const handlers = new Map<string, Handler>();
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let cursor = { x: 0, y: 0 };
  let made = 0;
  const overlay = new CardsOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/cards',
    makeWindow: () => {
      made += 1;
      return fakeWindow(calls, handlers);
    },
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }),
    fromC3: (b) => b, cursor: () => cursor,
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    screens: () => [MAIN, SIDE], figure: () => figure,
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  return {
    overlay, calls, pushed, made: () => made,
    call: (op: string, ...args: unknown[]) => ops.get(op)!(args, page),
    emit: (name: string, ...args: unknown[]) => (handlers.get(name) as ((...a: unknown[]) => void) | undefined)?.(...args),
    setCursor: (p: { x: number; y: number }) => { cursor = p; },
    setFigure: (f: { x: number; y: number; w: number; h: number } | null) => { figure = f; },
  };
}

test('clicks pass through but over the keys the page reports', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith(null);
  o.overlay.start(() => {});
  o.calls.length = 0;
  o.call('window.setInteractiveRegions', [{ x: 1200, y: 800, width: 100, height: 36 }]);
  // Window at DIP (0, 25): page (1250, 815) is DIP (1250, 840).
  o.setCursor({ x: 1250, y: 840 });
  t.mock.timers.tick(40);
  o.setCursor({ x: 600, y: 400 });
  t.mock.timers.tick(40);
  assert.deepEqual(o.calls, ['ignore false', 'ignore true']);
  assert.throws(() => o.call('window.setInteractiveRegions', Array.from({ length: 33 }, () => ({ x: 0, y: 0, width: 1, height: 1 }))));
  o.overlay.close();
});

test('close and a lost page take the table down; it opens again after', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const o = overlayWith(null);
  o.overlay.start(() => {});
  o.overlay.close();
  assert.equal(o.overlay.open, false);
  assert.equal(o.calls.at(-1), 'destroy');

  o.overlay.start(() => {});
  assert.equal(o.made(), 2);
  o.emit('render-process-gone');
  assert.equal(o.overlay.open, false);
});
