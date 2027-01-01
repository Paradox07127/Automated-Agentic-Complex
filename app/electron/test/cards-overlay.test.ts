import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Handler } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { CardsOverlayWindow } from '../src/main/cards-overlay.ts';
import { type ScreenInfo, screenUnderFoot } from '../src/common/placement.ts';
import { fakeWindow } from './fake-window.ts';

test('桌面打牌 covers the screen but takes clicks only over its keys, and a lost page takes it down', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { win, calls, emit } = fakeWindow(51);
  let ops: ReadonlyMap<string, Handler<PageSession>> = new Map(), cursor = { x: 1250, y: 840 };
  const frame = { x: 0, y: 0, w: 1440, h: 875 };
  const overlay = new CardsOverlayWindow({
    url: '', makeWindow: () => win, toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }), fromC3: (b) => b, cursor: () => cursor,
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    screens: () => [{ id: 1, frame, visibleFrame: frame }], figure: () => null,
  });
  overlay.start(() => {});
  calls.length = 0;
  ops.get('window.setInteractiveRegions')!([[{ x: 1200, y: 800, width: 100, height: 36 }]], undefined as never);
  cursor = { x: 600, y: 400 };
  t.mock.timers.tick(40);
  assert.deepEqual(calls, ['ignore false', 'ignore true forward']);
  // The helper may have changed the window for a step of hers.
  overlay.setClicksAgain();
  assert.deepEqual(calls.slice(2), ['ignore true forward']);
  emit('render-process-gone');
  assert.equal(calls.at(-1), 'destroy');
});

test('桌面打牌 takes a click on a key as soon as the pointer moved onto it, before any poll', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { win, calls, emit } = fakeWindow(55);
  let ops: ReadonlyMap<string, Handler<PageSession>> = new Map(), cursor = { x: 600, y: 400 };
  const frame = { x: 0, y: 0, w: 1440, h: 875 };
  const overlay = new CardsOverlayWindow({
    url: '', makeWindow: () => win, toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }), fromC3: (b) => b, cursor: () => cursor,
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    screens: () => [{ id: 1, frame, visibleFrame: frame }], figure: () => null,
  });
  overlay.start(() => {});
  ops.get('window.setInteractiveRegions')!([[{ x: 1200, y: 800, width: 100, height: 36 }]], undefined as never);
  calls.length = 0;
  cursor = { x: 1250, y: 840 };
  emit('before-mouse-event', {}, { type: 'mouseMove', x: 1250, y: 815, modifiers: [] });
  assert.deepEqual(calls, ['ignore false']);
  overlay.stop();
});

function overlayOn(makeWindow: () => ReturnType<typeof fakeWindow>['win']) {
  const [left, right] = [0, 1920].map((x, i) => ({ id: i + 1, frame: { x, y: 0, w: 1920, h: 1080 }, visibleFrame: { x, y: 0, w: 1920, h: 1080 } })) as [ScreenInfo, ScreenInfo];
  const at = { x: 800 };
  const overlay = new CardsOverlayWindow({
    url: '', makeWindow, toDip: (r) => ({ x: r.x, y: 1080 - (r.y + r.h), width: r.w, height: r.h }), fromC3: (b) => b, cursor: () => ({ x: 0, y: 0 }),
    register: () => {}, unregister: () => {}, baseOps: new Map(), screens: () => [left, right], figure: () => ({ x: at.x, y: 0, w: 300, h: 800 }),
  });
  return { overlay, at };
}

test('the window closed by the system ends the game, a stop does not', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { win, emit } = fakeWindow(52);
  const { overlay } = overlayOn(() => win);
  let gone = 0;
  overlay.start(() => { gone += 1; });
  emit('win:closed');
  assert.deepEqual([gone, overlay.open], [1, false]);
  const next = fakeWindow(53);
  const windows = [next.win, fakeWindow(56).win];
  const again = overlayOn(() => windows.shift()!).overlay;
  again.start(() => { gone += 1; });
  again.stop();
  again.start(() => { gone += 1; });
  next.emit('win:closed');
  assert.deepEqual([gone, again.open], [1, true]);
  again.stop();
});

test('a new game over the last results covers the display she is on now', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { win } = fakeWindow(54);
  const { overlay, at } = overlayOn(() => win);
  overlay.start(() => {});
  at.x = 2700;
  overlay.start(() => {});
  assert.equal(overlay.toPage({ x: 1920, y: 0, w: 10, h: 10 })?.x, 0);
});

test('seated with her feet under the screen, her table is on the display that shows her', () => {
  const frame = (x: number) => ({ x, y: 0, w: 1920, h: 1080 });
  const screens: ScreenInfo[] = [0, -1920].map((x, i) => ({ id: i + 1, frame: frame(x), visibleFrame: frame(x) }));
  assert.equal(screenUnderFoot({ x: -1200, y: -300, w: 440, h: 700 }, screens)?.id, 2);
  assert.equal(screenUnderFoot({ x: 5000, y: 0, w: 440, h: 700 }, screens)?.id, 1);
});
