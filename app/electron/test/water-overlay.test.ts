import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WaterState } from '../../../protocol/ui-bridge/desktop.mts';
import { PageSession } from '../src/common/page.ts';
import { UNHEARD } from '../src/common/c3.ts';
import type { C2a } from '../src/common/c3.generated.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import type { HostLink, LinkEvent } from '../src/main/renderer/link.ts';
import { WaterOverlayWindow } from '../src/main/water-overlay.ts';
import { fakeWindow } from './fake-window.ts';

const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };
const HER = { x: 700, y: 0, w: 200, h: 500 };

function setup() {
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let hear: (e: LinkEvent) => void = () => {};
  let seen: WaterState | null = null;
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) seen = JSON.parse(payload.data) as WaterState; });
  const sent: Omit<C2a['spray'], 'v' | 'type'>[] = [], told: [string, number][] = [];
  const now = { her: HER, welcome: true, age: 0 as number | null, screens: [MAIN], full: false };
  const window = fakeWindow(44);
  const overlay = new WaterOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/water', makeWindow: () => window.win,
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }),
    fromC3: (b) => b, screens: () => now.screens, cursor: () => ({ x: 0, y: 0 }),
    register: (_c, _p, m) => { ops = m; call('water.onState', 1); }, unregister: () => {}, baseOps: new Map(), figure: () => now.her,
    link: { on: (l: typeof hear) => { hear = l; return () => {}; }, sendSpray: (s) => { sent.push(s); if (now.full) hear({ kind: 'lost', reason: 'x' }); return !now.full; } } satisfies Pick<HostLink, 'on' | 'sendSpray'>,
    outline: ({ x, y }) => ({ hit: x >= now.her.x && x < now.her.x + now.her.w && y >= now.her.y && y < now.her.y + now.her.h, age: now.age }),
    welcome: () => now.welcome, tell: (kind, seconds) => told.push([kind, seconds]),
  });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  const swap = () => hear({ kind: 'message', message: { type: 'character_changed' } } as LinkEvent);
  /** What the page was told last. */
  const state = () => seen;
  return { overlay, window, call, swap, lose: () => hear({ kind: 'lost', reason: 'x' }), sent, told, now, state };
}

test('the water lands while it is on her, by where she is now, and stops with the press, the page and the renderer', () => {
  const t = setup();
  t.overlay.toggle();
  assert.deepEqual(t.state()?.her, { x: 700, y: 375, width: 200, height: 500 });
  t.call('water.spray', { x: 100, y: 600, from: 'left' });
  assert.deepEqual(t.sent, [], 'beside her');
  t.call('water.spray', { x: 710, y: 600, from: 'left' });
  t.overlay.tick();
  assert.deepEqual([t.sent, t.state()?.landing], [[{ landing: true, from: 'left' }], true]);
  // She steps out of a jet that stays where it is.
  t.now.her = { ...HER, x: 800 };
  t.overlay.tick();
  assert.deepEqual([t.sent.at(-1), t.state()?.landing], [{ landing: false, from: 'left' }, false]);
  t.now.her = HER;
  t.overlay.tick();
  t.call('water.spray', null);
  t.call('water.spray', { x: 710, y: 600, from: 'right' });
  t.overlay.toggle();
  assert.deepEqual(t.sent.slice(2), [{ landing: true, from: 'left' }, { landing: false, from: 'left' }, { landing: true, from: 'right' }, { landing: false, from: 'right' }]);
  assert.deepEqual(t.told, [['splash', 0]], 'one, however often the water stops for a moment');

  t.overlay.toggle();
  t.call('water.spray', { x: 710, y: 600, from: 'left' });
  const before = t.sent.length;
  t.lose();
  assert.deepEqual([t.overlay.open, t.sent.length], [false, before], 'nobody hears it');

  // The link can go as the water is told.
  t.told.length = 0;
  t.overlay.toggle();
  t.now.full = true;
  t.call('water.spray', { x: 710, y: 600, from: 'left' });
  assert.deepEqual([t.overlay.open, t.told], [false, []]);
});

test('it goes with her to another display, and away with the last one', () => {
  const t = setup();
  t.overlay.toggle();
  t.now.screens = [{ id: 2, frame: { x: 0, y: 0, w: 1200, h: 900 }, visibleFrame: { x: 0, y: 100, w: 1200, h: 775 } }];
  t.overlay.screensChanged();
  assert.deepEqual(t.window.win.getBounds(), { x: 0, y: 25, width: 1200, height: 775 });
  t.call('water.spray', { x: 710, y: 600, from: 'left' });
  assert.equal(t.state()?.landing, true);
  t.now.screens = [];
  t.overlay.screensChanged();
  assert.equal(t.overlay.open, false);
});

test('an outline the renderer no longer sends is not hit', () => {
  const t = setup();
  t.now.age = null;
  t.overlay.toggle();
  t.call('water.spray', { x: 710, y: 600, from: 'left' });
  assert.deepEqual(t.sent, []);
  t.now.age = 0;
  t.overlay.tick();
  t.now.age = UNHEARD;
  t.overlay.tick();
  assert.deepEqual([t.sent, t.state()?.landing], [[{ landing: true, from: 'left' }, { landing: false, from: 'left' }], false]);
  t.overlay.stop();
});

test('it is for a character on the screen and ends with its page, and the renderer hears that the water stopped', () => {
  const t = setup();
  for (const leave of [() => { t.now.welcome = false; t.overlay.changed(); }, () => t.window.emit('render-process-gone')]) {
    t.now.welcome = true;
    t.overlay.toggle();
    t.call('water.spray', { x: 710, y: 600, from: 'left' });
    leave();
    assert.deepEqual([t.overlay.open, t.sent.splice(0)], [false, [{ landing: true, from: 'left' }, { landing: false, from: 'left' }]]);
  }
  t.now.welcome = false;
  t.overlay.toggle();
  assert.equal(t.overlay.open, false, 'she is hidden');
});

test('the time she is sprayed adds up from the first hit, also while she dodges, and starts anew with the page and the character', ({ mock }) => {
  let now = 1000;
  mock.method(performance, 'now', () => now);
  const t = setup();
  const pass = (seconds: number) => {
    for (let i = 0; i < seconds * 10; i++) {
      now += 100;
      t.overlay.tick();
    }
  };
  const heard = () => t.told.splice(0);
  const on = { x: 710, y: 600, from: 'left' }, off = { ...on, x: 100 };
  t.overlay.toggle();
  t.call('water.spray', off);
  pass(20);
  assert.deepEqual(heard(), [], 'beside her it never counts');
  // A clock that stood still before the first hit.
  now += 12_000;
  t.call('water.spray', on);
  pass(4);
  // The next water needs longer to reach her: it is the same splash.
  t.call('water.spray', null);
  t.call('water.spray', on);
  assert.deepEqual(heard(), [['splash', 0]]);
  t.call('water.spray', off);
  pass(2);
  assert.deepEqual(heard(), [['spraying', 5]], 'she dodged for a moment');
  pass(20);
  t.call('water.spray', null);
  pass(20);
  assert.deepEqual(heard(), [], 'no water, no time');
  t.call('water.spray', on);
  pass(4);
  assert.deepEqual(heard(), [['splash', 7], ['spraying', 10]]);
  t.swap();
  pass(5.5);
  assert.deepEqual(heard(), [['splash', 0], ['spraying', 5]], 'another character has not been sprayed yet');
  t.overlay.toggle();
  t.overlay.toggle();
  t.call('water.spray', on);
  assert.deepEqual(heard(), [['splash', 0]]);
  t.overlay.stop();
});
