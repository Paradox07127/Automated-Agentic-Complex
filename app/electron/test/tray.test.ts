// The tray icon's clicks (src/main/desktop/tray.ts): StatusItemClick.route's cases, what each click does, and Electron's
// tray events read on macOS and Windows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Rect } from '../src/common/placement.ts';
import { trayClick, trayClickOf, type TrayPorts } from '../src/main/desktop/tray.ts';

/** A fake desktop whose console opens and closes, and a fake menu; records each call. */
function harness(open = false) {
  const calls: string[] = [], lines: string[] = [];
  const state = { open };
  const desktop = {
    get consoleOpen() { return state.open; },
    openConsole: (r: Rect | null) => { calls.push(`open ${JSON.stringify(r)}`); state.open = true; },
    closeConsole: () => { calls.push('close'); state.open = false; },
  };
  const ports = (withDesktop = true): TrayPorts => ({ desktop: withDesktop ? desktop : null,
    toPlacement: (b) => ({ x: b.x, y: 1080 - (b.y + b.height), w: b.width, h: b.height }),
    popUpMenu: () => calls.push('menu'), log: (l) => lines.push(l) });
  return { calls, lines, ports };
}
const BOUNDS = { x: 1500, y: 0, width: 24, height: 24 };

test('tray: a left click opens the console under the icon, the next one closes it', () => {
  const h = harness();
  trayClick({ right: false, option: false, bounds: BOUNDS }, h.ports());
  assert.deepEqual(h.calls, ['open {"x":1500,"y":1056,"w":24,"h":24}']);
  trayClick({ right: false, option: false, bounds: BOUNDS }, h.ports());
  assert.deepEqual(h.calls.slice(1), ['close']);
  assert.deepEqual(h.lines, []);
});

test('tray: on Windows a left click goes to the console whatever the keys; a right click pops the menu up', () => {
  const taskbar = { x: 1700, y: 1040, width: 24, height: 24 };
  assert.deepEqual(trayClickOf('windows', false, { altKey: true }, taskbar), { right: false, option: false, bounds: taskbar });
  assert.deepEqual(trayClickOf('windows', true, {}, taskbar), { right: true, option: false, bounds: taskbar });
  const h = harness();
  trayClick(trayClickOf('windows', false, {}, taskbar), h.ports());
  assert.deepEqual(h.calls, ['open {"x":1700,"y":16,"w":24,"h":24}'], 'the console at the icon');
  trayClick(trayClickOf('windows', true, {}, taskbar), h.ports());
  assert.deepEqual(h.calls.slice(1), ['close', 'menu']);
});
