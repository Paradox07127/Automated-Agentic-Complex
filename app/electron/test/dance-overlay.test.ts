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
  const made: string[][] = [], cursor = { x: 0, y: 0 }, kept = { on: true, volume: 0.8 };
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const overlay = new DanceOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/dance', cursor: () => cursor,
    makeWindow: () => { const w = fakeWindow(50 + made.length); made.push(w.calls); return w.win; },
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }), fromC3: (b) => b, screens: () => [MAIN],
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    figure: () => ({ x: 700, y: 300, w: 180, h: 280 }), enabled: () => kept.on, volume: () => kept.volume,
    setVolume: (v) => { kept.volume = v; overlay.volumeChanged(); },
  });
  const states: DanceBarState[] = [];
  const follow = () => (overlay as unknown as { states: EventSource }).states.subscribe((e) => { states.push(JSON.parse(e.data) as DanceBarState); }, () => {});
  return { overlay, made, cursor, kept, states, follow, call: (op: string, ...args: unknown[]) => ops.get(op)!(args, new PageSession(() => {})) };
}
const DANCE = { id: 'mmd_a', title: '甲', previous: false, next: true };

test('the strip stands over the Dock while she dances, comes up under a resting pointer and leaves the keyboard to the app in front', async () => {
  const s = strip();
  try {
    s.overlay.plays(DANCE);
    s.follow();
    assert.ok(s.made[0]!.includes('bounds 410,746 620x72'));
    assert.deepEqual(s.states.at(-1), { ...DANCE, near: false, volume: 0.8 });
    Object.assign(s.cursor, { x: 700, y: 780 });
    s.overlay.tick();
    assert.equal(s.states.at(-1)!.near, false, 'a pointer on its way');
    assert.ok(await until(2, () => s.states.at(-1)!.near));
    Object.assign(s.cursor, { x: 700, y: 300 });
    assert.ok(await until(2, () => !s.states.at(-1)!.near));
    s.call('dance.setVolume', 3);
    assert.equal(s.states.at(-1)!.volume, 1);
    assert.ok(!s.made[0]!.includes('focus'));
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
