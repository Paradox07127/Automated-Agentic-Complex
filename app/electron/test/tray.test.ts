import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trayClick, trayClickOf } from '../src/main/desktop/tray.ts';
import { iconBitmap } from '../src/main/menus/icon.ts';

test('tray: on Windows a left click opens the console at the icon whatever the keys; a right click closes it and pops the menu up', () => {
  const calls: unknown[] = [], bounds = { x: 1700, y: 1040, width: 24, height: 24 };
  const ports = { desktop: { consoleOpen: false, openConsole: (r: unknown) => calls.push(r), closeConsole: () => calls.push('close') },
    toPlacement: () => ({ x: 1700, y: 16, w: 24, h: 24 }), popUpMenu: () => calls.push('menu'), log() {} };
  trayClick(trayClickOf('windows', false, { altKey: true }, bounds), ports);
  trayClick(trayClickOf('windows', true, {}, bounds), ports);
  assert.deepEqual(calls, [{ x: 1700, y: 16, w: 24, h: 24 }, 'close', 'menu']);
});

test('a state mark leaves the emblem of the Windows notification area icon at its size', () => {
  const plain = iconBitmap('normal', 0, true);
  const top = (b: typeof plain) => b.pixels.subarray(0, b.width * 4 * (b.height / 3));
  for (const state of ['recording', 'error', 'pendingApproval'] as const) {
    const marked = iconBitmap(state, 3, true);
    assert.deepEqual([marked.width, marked.height], [plain.width, plain.height]);
    if (state !== 'pendingApproval') assert.deepEqual(top(marked), top(plain));
    assert.notDeepEqual(marked.pixels, plain.pixels);
  }
});
