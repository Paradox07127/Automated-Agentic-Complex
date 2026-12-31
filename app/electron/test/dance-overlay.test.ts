import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DanceBarState } from '../../../protocol/ui-bridge/desktop.mts';
import { type EventSource, PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { DanceOverlayWindow } from '../src/main/dance-overlay.ts';
import { fakeWindow } from './fake-window.ts';
import { until } from './wait.ts';

const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 70, w: 1440, h: 805 } };
/** Beside it, and lower than the window. */
const LOW: ScreenInfo = { id: 2, frame: { x: 1440, y: 0, w: 1280, h: 480 }, visibleFrame: { x: 1440, y: 0, w: 1280, h: 480 } };

function strip() {
  let emit: ReturnType<typeof fakeWindow>['emit'];
  const made: string[][] = [], presses = new Set<(at: { x: number; y: number }) => void>(), cursor = { x: 0, y: 0 }, kept = { on: true, bar: true, volume: 0.8, onHer: false, x: 700 };
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const overlay = new DanceOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/dance', cursor: () => cursor,
    makeWindow: () => { const w = fakeWindow(50 + made.length); made.push(w.calls); emit = w.emit; return Object.assign(w.win, { blur: () => { w.calls.push('blur'); } }); },
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }), fromC3: (b) => b, screens: () => [MAIN, LOW],
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    figure: () => ({ x: kept.x, y: 300, w: 180, h: 100 }), enabled: () => kept.on, bar: () => kept.bar, volume: () => kept.volume, onHer: () => kept.onHer,
    mouseDowns: (listener) => (presses.add(listener), () => void presses.delete(listener)),
    setVolume: (v) => { kept.volume = v; overlay.settingChanged(); },
  });
  const states: DanceBarState[] = [];
  const follow = () => (overlay as unknown as { states: EventSource }).states.subscribe((e) => { states.push(JSON.parse(e.data) as DanceBarState); }, () => {});
  return { overlay, emit: (name: string, ...args: unknown[]) => emit(name, ...args), made, cursor, kept, states, follow, presses, press: (x: number, y: number) => [...presses].forEach((p) => p({ x, y })), call: (op: string, ...args: unknown[]) => ops.get(op)!(args, new PageSession(() => {})) };
}
const DANCE = { id: 'mmd_a', title: '甲', previous: false, next: true, lyrics: null };
const LYRICS = { lines: [{ from: 1, to: 2, rows: [{ text: 'あ' }] }], offsetS: -0.5 };

test('the strip stands over the Dock while she dances and leaves the keyboard to the app in front; the pointer resting on its place or on her brings it up', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const s = strip();
  try {
    s.overlay.plays(DANCE);
    s.follow();
    assert.ok(s.made[0]!.includes('bounds 120,298 1200x520'));
    assert.deepEqual(s.states.at(-1), { ...DANCE, startsAt: null, bar: true, near: false, volume: 0.8 });
    const near = (ms: number) => {
      for (const until = now + ms; now < until;) t.mock.timers.tick((now += 50, 50));
      return s.states.at(-1)!.near;
    };
    // Beside the bar in its window, where only the lyrics are.
    Object.assign(s.cursor, { x: 300, y: 780 });
    assert.equal(near(1000), false);
    // Over its window, above the bar: the slider's room.
    Object.assign(s.cursor, { x: 700, y: 700 });
    assert.equal(near(1000), false);
    s.call('window.setInteractiveRegions', [{ x: 560, y: 380, width: 60, height: 60 }]);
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

test('lyrics that are an effect file have all of her screen, the next dance in the list its own room', () => {
  const s = strip();
  const at = () => s.made[0]!.filter((line) => line.startsWith('bounds')).at(-1);
  try {
    s.overlay.plays({ ...DANCE, lyrics: { script: 'a.ass', fonts: [], offsetS: 0 } });
    const whole = at();
    s.overlay.plays(DANCE);
    assert.equal(at(), 'bounds 120,298 1200x520');
    s.overlay.plays({ ...DANCE, lyrics: { script: 'a.ass', fonts: [], offsetS: 0 } });
    assert.deepEqual([at(), whole], [whole, 'bounds 0,25 1440x793']);
  } finally {
    s.overlay.stop();
  }
});

test('the next dance in the list shows on the display she has moved to, within it', () => {
  const s = strip();
  try {
    s.overlay.plays(DANCE);
    s.kept.x = 2000;
    s.overlay.plays({ ...DANCE, id: 'mmd_b' });
    assert.equal(s.made[0]!.filter((line) => line.startsWith('bounds')).at(-1), 'bounds 1480,420 1200x468');
  } finally {
    s.overlay.stop();
  }
});

test('on a display that changes under her dance the strip stands where she is then; with the strip off the pointer on her tells the page nothing', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const s = strip();
  try {
    s.kept.bar = false;
    s.overlay.plays({ ...DANCE, lyrics: LYRICS });
    s.follow();
    s.kept.x = 2000;
    s.overlay.screensChanged();
    assert.ok(s.made[0]!.at(-1)!.startsWith('bounds 14'), s.made[0]!.join());
    const told = s.states.length;
    s.kept.onHer = true;
    t.mock.timers.tick(1000);
    assert.equal(s.states.length, told);
  } finally {
    s.overlay.stop();
  }
});

test('a drag that leaves the bar keeps the pointer until it is let go', () => {
  const s = strip();
  try {
    s.overlay.plays(DANCE);
    Object.assign(s.cursor, { x: 700, y: 780 });
    s.call('window.setInteractiveRegions', [{ x: 360, y: 448, width: 480, height: 72 }]);
    s.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left', x: 580, y: 482 });
    Object.assign(s.cursor, { x: 700, y: 300 });
    s.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'right', x: 580, y: 2 });
    s.overlay.tick();
    assert.equal(s.made[0]!.at(-1), 'ignore false');
    s.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left', x: 580, y: 2 });
    s.overlay.tick();
    assert.equal(s.made[0]!.at(-1), 'ignore true forward');
    // Let go where the page does not hear it.
    Object.assign(s.cursor, { x: 700, y: 780 });
    s.overlay.tick();
    s.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left', x: 580, y: 482 });
    Object.assign(s.cursor, { x: 700, y: 300 });
    s.emit('before-mouse-event', {}, { type: 'mouseMove', modifiers: ['leftbuttondown'], x: 580, y: 2 });
    s.overlay.tick();
    assert.equal(s.made[0]!.at(-1), 'ignore false');
    s.emit('before-mouse-event', {}, { type: 'mouseMove', modifiers: [], x: 580, y: 2 });
    s.overlay.tick();
    assert.equal(s.made[0]!.at(-1), 'ignore true forward');
  } finally {
    s.overlay.stop();
  }
});

test('the lyrics stand there without the strip where it is switched off, and go with their switch', () => {
  const s = strip();
  try {
    s.kept.bar = false;
    s.overlay.plays(DANCE);
    assert.equal(s.overlay.open, false, 'nothing to show');
    s.overlay.plays({ ...DANCE, lyrics: LYRICS });
    s.follow();
    assert.deepEqual(s.states.at(-1), { ...DANCE, startsAt: null, lyrics: LYRICS, bar: false, near: false, volume: 0.8 });
    s.kept.bar = true;
    s.overlay.settingChanged();
    assert.equal(s.states.at(-1)!.bar, true);
    s.overlay.plays(DANCE);
    assert.deepEqual([s.states.at(-1)!.lyrics, s.overlay.open], [null, true]);
    s.kept.bar = false;
    s.overlay.settingChanged();
    assert.equal(s.overlay.open, false);
    s.kept.bar = true;
    s.overlay.settingChanged();
    assert.equal(s.overlay.open, true, 'on again during the song');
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

test('a count that is over takes its window along: the page of the dance after it shows the strip for its first seconds', () => {
  const s = strip();
  try {
    s.overlay.plays(DANCE, Date.now() + 5000);
    s.overlay.plays(null);
    assert.equal(s.overlay.open, false);
    s.overlay.plays(DANCE);
    assert.equal(s.made.length, 2);
  } finally {
    s.overlay.stop();
  }
});

/** What the page asks for with its lists open, and without. */
const LISTS = { width: 510, height: 760 }, STRIP = { width: 510, height: 68 };

test('the lists over the strip get their room within her screen until a press elsewhere, which one on them is not', () => {
  const s = strip();
  const at = () => s.made[0]!.filter((line) => line.startsWith('bounds')).at(-1);
  try {
    s.overlay.plays(DANCE);
    s.follow();
    assert.equal(s.presses.size, 0, 'no watch of the mouse for the strip alone');
    s.call('window.setContentSize', LISTS);
    assert.deepEqual([at(), s.states.at(-1)!.open], ['bounds 120,58 1200x760', true]);
    s.call('window.setInteractiveRegions', [{ x: 345, y: 100, width: 510, height: 590 }]);
    // C3 points are the placement space's here, y up.
    s.press(700, 500);
    assert.equal(s.states.at(-1)!.open, true);
    s.overlay.plays({ ...DANCE, id: 'mmd_b' });
    assert.deepEqual([at(), s.states.at(-1)!.open], ['bounds 120,58 1200x760', true], 'the next dance leaves them open');
    s.press(200, 500);
    assert.deepEqual([at(), s.states.at(-1)!.open, s.presses.size], ['bounds 120,298 1200x520', false, 0]);
    s.call('window.setContentSize', LISTS);
    s.call('window.setContentSize', STRIP);
    assert.deepEqual([at(), s.states.at(-1)!.open], ['bounds 120,298 1200x520', false], 'its own key');

    s.kept.x = 2000;
    s.overlay.plays({ ...DANCE, id: 'mmd_c' });
    s.call('window.setContentSize', LISTS);
    assert.equal(at(), 'bounds 1480,420 1200x468', 'a low screen');
    s.kept.x = 700;
    s.overlay.plays({ ...DANCE, lyrics: { script: 'a.ass', fonts: [], offsetS: 0 } });
    assert.equal(at(), 'bounds 0,25 1440x793', 'an effect file has the whole screen already');
    s.overlay.stop();
    assert.equal(s.presses.size, 0);
    s.overlay.plays(DANCE);
    assert.notEqual(s.states.at(-1)!.open, true, 'closed for the next show');
  } finally {
    s.overlay.stop();
  }
});

test('the window takes the keyboard for the search field alone, and gives it back as the lists close or the dance ends', () => {
  const s = strip();
  const keys = () => s.made.at(-1)!.filter((line) => /^(focus|blur)/.test(line)).slice(1);
  try {
    s.overlay.plays(DANCE);
    s.call('window.takeKey');
    assert.deepEqual(keys(), [], 'the strip has nothing to type in');
    s.call('window.setContentSize', LISTS);
    s.call('window.setInteractiveRegions', [{ x: 345, y: 100, width: 510, height: 590 }]);
    s.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left', x: 500, y: 400 });
    assert.deepEqual(keys(), [], 'a press on a row');
    s.call('window.takeKey');
    assert.deepEqual(keys(), ['focusable true', 'focus']);
    s.call('window.setContentSize', STRIP);
    assert.deepEqual(keys().slice(2), ['blur', 'focusable false']);
    s.call('window.setContentSize', LISTS);
    s.call('window.takeKey');
    s.overlay.stop();
    assert.ok(keys().slice(6).includes('blur'));
  } finally {
    s.overlay.stop();
  }
});
