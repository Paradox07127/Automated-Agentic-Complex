import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DanceBarState } from '../../../protocol/ui-bridge/desktop.mts';
import { type EventSource, PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { DanceOverlayWindow } from '../src/main/dance-overlay.ts';
import { fakeWindow } from './fake-window.ts';
import { until } from './wait.ts';

const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 70, w: 1440, h: 805 } };

function strip() {
  let emit: ReturnType<typeof fakeWindow>['emit'];
  const made: string[][] = [], cursor = { x: 0, y: 0 }, kept = { on: true, volume: 0.8, onHer: false };
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const overlay = new DanceOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/dance', cursor: () => cursor,
    makeWindow: () => { const w = fakeWindow(50 + made.length); made.push(w.calls); emit = w.emit; return w.win; },
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }), fromC3: (b) => b, screens: () => [MAIN],
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    figure: () => ({ x: 700, y: 300, w: 180, h: 280 }), enabled: () => kept.on, volume: () => kept.volume, onHer: () => kept.onHer,
    setVolume: (v) => { kept.volume = v; overlay.volumeChanged(); },
  });
  const states: DanceBarState[] = [];
  const follow = () => (overlay as unknown as { states: EventSource }).states.subscribe((e) => { states.push(JSON.parse(e.data) as DanceBarState); }, () => {});
  return { overlay, emit: (name: string, ...args: unknown[]) => emit(name, ...args), made, cursor, kept, states, follow, call: (op: string, ...args: unknown[]) => ops.get(op)!(args, new PageSession(() => {})) };
}
const DANCE = { id: 'mmd_a', title: '甲', previous: false, next: true };

test('the strip stands over the Dock while she dances and leaves the keyboard to the app in front; the pointer resting on its place or on her brings it up', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const s = strip();
  try {
    s.overlay.plays(DANCE);
    s.follow();
    assert.ok(s.made[0]!.includes('bounds 480,586 480x232'));
    assert.deepEqual(s.states.at(-1), { ...DANCE, near: false, volume: 0.8 });
    const near = (ms: number) => {
      for (const until = now + ms; now < until;) t.mock.timers.tick((now += 50, 50));
      return s.states.at(-1)!.near;
    };
    // Over its window, above the bar: the slider's room.
    Object.assign(s.cursor, { x: 700, y: 700 });
    assert.equal(near(1000), false);
    s.call('window.setInteractiveRegions', [{ x: 200, y: 20, width: 60, height: 140 }]);
    assert.equal(near(1000), true, 'on the slider');
    s.call('window.setInteractiveRegions', []);
    assert.equal(near(2100), false);
    for (const [there, away] of [[() => Object.assign(s.cursor, { x: 700, y: 780 }), () => Object.assign(s.cursor, { x: 700, y: 300 })],
      [() => { s.kept.onHer = true; }, () => { s.kept.onHer = false; }]] as const) {
      there();
      assert.equal(near(200), false, 'a pointer on its way');
      assert.equal(near(200), true);
      away();
      assert.equal(near(1900), true);
      there();
      near(50);
      away();
      assert.equal(near(1900), true, 'counted again from the last leaving');
      assert.equal(near(300), false);
    }
    s.call('dance.setVolume', 3);
    assert.equal(s.states.at(-1)!.volume, 1);
    assert.ok(!s.made[0]!.includes('focus'));
  } finally {
    s.overlay.stop();
  }
});

test('a drag that leaves the bar keeps the pointer until it is let go', () => {
  const s = strip();
  try {
    s.overlay.plays(DANCE);
    Object.assign(s.cursor, { x: 700, y: 780 });
    s.call('window.setInteractiveRegions', [{ x: 0, y: 160, width: 480, height: 72 }]);
    s.emit('before-mouse-event', {}, { type: 'mouseDown', x: 220, y: 194 });
    Object.assign(s.cursor, { x: 700, y: 300 });
    s.overlay.tick();
    assert.equal(s.made[0]!.at(-1), 'ignore false');
    s.emit('before-mouse-event', {}, { type: 'mouseUp', x: 220, y: -286 });
    s.overlay.tick();
    assert.equal(s.made[0]!.at(-1), 'ignore true');
  } finally {
    s.overlay.stop();
  }
});

test('one strip stays through the dances of a list and goes after the last; switched off there is none', async () => {
  const s = strip();
  try {
    s.overlay.plays(DANCE);
    s.overlay.plays(null);
    s.overlay.plays({ ...DANCE, id: 'mmd_b', previous: true, next: false });
    assert.equal(s.made.length, 1);
    assert.ok(s.overlay.open);
    s.overlay.plays(null);
    assert.ok(await until(4, () => !s.overlay.open));
    s.kept.on = false;
    s.overlay.plays(DANCE);
    assert.deepEqual([s.overlay.open, s.made.length], [false, 1]);
  } finally {
    s.overlay.stop();
  }
});
