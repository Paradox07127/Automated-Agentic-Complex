import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { trayClick } from '../src/main/desktop/tray.ts';
import type { MenuBarIconState } from '../src/common/menus.ts';
import { iconFile } from '../src/main/menus/icon.ts';

test('tray: a left click opens the console at the icon; a right click closes it and pops the menu up', () => {
  const calls: unknown[] = [], bounds = { x: 1700, y: 1040, width: 24, height: 24 };
  const ports = { desktop: { consoleOpen: false, openConsole: (r: unknown) => calls.push(r), closeConsole: () => calls.push('close') },
    toPlacement: () => ({ x: 1700, y: 16, w: 24, h: 24 }), popUpMenu: () => calls.push('menu'), log() {} };
  trayClick(false, bounds, ports);
  trayClick(true, bounds, ports);
  assert.deepEqual(calls, [{ x: 1700, y: 16, w: 24, h: 24 }, 'close', 'menu']);
});

test('every state and count has its picture, and the Windows notification area icon keeps one size', () => {
  const states = Object.keys({ normal: 0, pendingApproval: 0, recording: 0, error: 0, restarting: 0, hidden: 0, switching: 0, observationPaused: 0,
    meetingMode: 0, clickThroughAll: 0, quiet: 0 } satisfies Record<MenuBarIconState, 0>) as MenuBarIconState[];
  for (const square of [false, true]) {
    for (const state of states) {
      for (const badge of state === 'pendingApproval' ? [1, 9, 10, 42] : [0]) {
        const png = readFileSync(join(import.meta.dirname, '../tray', iconFile(state, badge, square)));
        const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
        assert.ok(height === 36 && (square ? width === 36 : width >= 36), `${state} ${badge} ${width}x${height}`);
      }
    }
  }
});
