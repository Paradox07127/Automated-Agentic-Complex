import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Handler } from '../src/common/bridge.ts';
import type { PageSession } from '../src/common/page.ts';
import { CardsOverlayWindow } from '../src/main/cards-overlay.ts';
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
  assert.deepEqual(calls, ['ignore false', 'ignore true']);
  emit('render-process-gone');
  assert.equal(calls.at(-1), 'destroy');
});
