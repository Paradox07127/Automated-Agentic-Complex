import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Display, Rectangle } from 'electron';
import type { C3Message } from '../src/common/c3.ts';
import type { A2cMessage } from '../src/common/c3.generated.ts';
import { defaultAnchor, launchDisplay, type ScreenInfo } from '../src/common/placement.ts';
import { AvatarPlacer, type PlacementLink } from '../src/main/placement/controller.ts';
import { PlacementFiles, readState, saveLastCharacter } from '../src/main/placement/store.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { until } from './wait.ts';
import { DisplayKeys, dipRect, placementSpace, type PlacementSpace } from '../src/main/platform/screens.ts';
import type { CommandResult, LinkEvent } from '../src/main/renderer/link.ts';

const main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 70, w: 1440, h: 805 } };
const side: ScreenInfo = { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1055 } };
function tempDir(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'e2b-p-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('applied placement: per display, with the last display and her scale, across a restart; without a display key only the scale', () => {
  const t = tempDir();
  try {
    const store = new PlacementFiles(t.dir);
    store.recordReported({ x: 100, y: 200, scale: 1.2, displayId: 11 }, 'si', 11);
    const restarted = new PlacementFiles(t.dir);
    assert.deepEqual(restarted.placements.si, { 11: { x: 100, y: 200, scale: 1.2 } });
    restarted.recordReported({ x: -100, y: 50, scale: 1.4, displayId: 22 }, 'si', 22);
    const final = new PlacementFiles(t.dir), state = readState(t.dir);
    assert.deepEqual(final.placements.si?.[22], { x: -100, y: 50, scale: 1.4 });
    assert.equal(launchDisplay(state, 'si', [{ ...main, id: 11 }, { ...side, id: 22 }], (id) => id)?.id, 22);
    assert.deepEqual(state.fullscreen_scale, { si: 1.4 });
    assert.equal(final.placements.aster, undefined);

    const other = tempDir();
    try {
      new PlacementFiles(other.dir).recordReported({ x: 1, y: 2, scale: 3, displayId: 9 }, 'si', null);
      assert.deepEqual(readState(other.dir), { fullscreen_scale: { si: 3 } });
      assert.deepEqual(new PlacementFiles(other.dir).placements, {});
    } finally {
      other.done();
    }
  } finally {
    t.done();
  }
});

test('a placements.json with one bad entry is set aside whole, so the good places in it are not written over', () => {
  const t = tempDir();
  try {
    const saved = '{"si":{"1":{"x":5,"y":6,"scale":1}},"aster":{"1":{"x":"left","y":2,"scale":1}}}';
    writeFileSync(join(t.dir, 'placements.json'), saved);
    new PlacementFiles(t.dir).recordPlacement('birch', 1, { x: 1, y: 2, scale: 1 });
    assert.equal(readFileSync(join(t.dir, 'placements.json.unreadable'), 'utf8'), saved);
  } finally {
    t.done();
  }
});

test('a malformed file reads as empty and moves to <name>.unreadable, so a save does not write over it', () => {
  const t = tempDir();
  try {
    writeFileSync(join(t.dir, 'placements.json'), '[');
    writeFileSync(join(t.dir, 'state.json'), '{"last_character":');
    const files = new PlacementFiles(t.dir);
    assert.deepEqual(files.placements, {});
    files.recordReported({ x: 1, y: 2, scale: 1, displayId: 1 }, 'aster', 1);
    saveLastCharacter(t.dir, 'aster');
    assert.deepEqual(new PlacementFiles(t.dir).placements, { aster: { 1: { x: 1, y: 2, scale: 1 } } });
    assert.equal(readState(t.dir).last_character, 'aster');
    assert.equal(readFileSync(join(t.dir, 'placements.json.unreadable'), 'utf8'), '[');
    assert.equal(readFileSync(join(t.dir, 'state.json.unreadable'), 'utf8'), '{"last_character":');
  } finally {
    t.done();
  }
});

/** A HostLink stand-in: records what the placement sends. */
class FakeLink implements PlacementLink {
  capabilities = ['placement', 'keep_clear', 'ack'];
  currentCharacter: string | null = 'aster';
  hidden = false;
  readonly sent: C3Message[] = [];
  private listeners = new Set<(e: LinkEvent) => void>();
  on(listener: (e: LinkEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(e: LinkEvent): void { for (const l of this.listeners) l(e); }
  message(m: Record<string, unknown>): void { this.emit({ kind: 'message', message: { v: 1, ...m } as A2cMessage }); }
  hello(): void { this.emit({ kind: 'hello', hello: { v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, capabilities: [] } }); }
  send(m: C3Message): boolean { this.sent.push(m); return true; }
  /** What the next set_placement is answered; `ok` without one. */
  readonly answers: CommandResult[] = [];
  sendSetPlacement(p: { x?: number; y?: number; scale?: number; ground?: number }, onResult?: (r: CommandResult) => void): boolean {
    if (!this.capabilities.includes('placement')) return false;
    this.sent.push({ v: 1, type: 'set_placement', ...p });
    onResult?.(this.answers.shift() ?? { ok: true });
    return true;
  }
  take(): C3Message[] { return this.sent.splice(0); }
}

function placer(space: PlacementSpace) {
  const t = tempDir(), link = new FakeLink();
  const p = new AvatarPlacer({ link, supportDir: t.dir, space, stayInPlace: () => false, keyIdle: () => 60, unitAt: () => 1,
    mainWindow: () => null, keepClearSources: () => [], log: () => {} });
  p.start();
  return { p, link, dir: t.dir, done: () => { p.stop(); t.done(); } };
}

test('地面高度: saved per character on 完成, told to every new renderer and at every switch, again after a busy one', async () => {
  const s = placer({ fromDip: () => ({ x: 0, y: 0, w: 0, h: 0 }), rectFromC3: (r) => r, rectToC3: (r) => r, pointFromC3: (p) => p,
    pointToC3: (p) => p, displayFromC3: (id) => id, displayKey: (id) => id, screens: () => [main, side] });
  const grounds = () => s.link.take().flatMap((m) => (m.ground === undefined ? [] : [m.ground]));
  try {
    s.link.hello();
    assert.deepEqual(grounds(), [], 'nothing saved: the renderer keeps its own line');
    s.p.resizeGround(64);
    assert.deepEqual([grounds(), readState(s.dir).ground], [[64], undefined], 'a live line is not saved');
    s.p.resizeCommit(1, 80);
    assert.deepEqual([grounds(), readState(s.dir).ground], [[80], { aster: 80 }]);
    s.link.answers.push({ ok: false, reason: 'busy' });
    s.link.hello();
    assert.deepEqual(grounds(), [80]);
    await until(2, () => s.link.sent.length > 0);
    assert.deepEqual(grounds(), [80]);
    for (const [character, ground] of [['birch', 0], ['aster', 80]] as const) {
      s.link.currentCharacter = character;
      s.link.message({ type: 'character_changed', id: character });
      assert.deepEqual(grounds(), [ground]);
    }
  } finally {
    s.done();
  }
});

const display = (id: number, bounds: Rectangle, workArea: Rectangle) => ({ id, bounds, workArea }) as unknown as Display;

test('macOS: a second display left of and above the main one; she and a panel go to the display they were on, y up from the main one\'s bottom', () => {
  const primary = display(1, { x: 0, y: 0, width: 1440, height: 900 }, { x: 0, y: 25, width: 1440, height: 805 });
  const second = display(2, { x: -1920, y: -1080, width: 1920, height: 1080 }, { x: -1920, y: -1055, width: 1920, height: 1055 });
  const screen = { getAllDisplays: () => [second, primary], getPrimaryDisplay: () => primary };
  const space = placementSpace(screen, 'mac');
  assert.deepEqual(space.screens(), [{ id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 70, w: 1440, h: 805 } },
    { id: 2, frame: { x: -1920, y: 900, w: 1920, h: 1080 }, visibleFrame: { x: -1920, y: 900, w: 1920, h: 1055 } }]);
  assert.deepEqual(dipRect(screen, 'mac')({ x: -1900, y: 1000, w: 300, h: 100 }), { x: -1900, y: -200, width: 300, height: 100 });
});

test('Windows: DIPs go to physical pixels by dipToScreenRect, then y up; C3 (physical, y down) maps to the same space', () => {
  const scale = (r: Rectangle): Rectangle => ({ x: r.x * 1.5, y: r.y * 1.5, width: r.width * 1.5, height: r.height * 1.5 });
  const primary = display(7, { x: 0, y: 0, width: 1280, height: 720 }, { x: 0, y: 0, width: 1280, height: 690 });
  const space = placementSpace({ getAllDisplays: () => [primary], getPrimaryDisplay: () => primary, dipToScreenRect: (_w, r) => scale(r) }, 'windows');
  const [screen] = space.screens();
  assert.deepEqual(screen, { id: 7, frame: { x: 0, y: -1080, w: 1920, h: 1080 }, visibleFrame: { x: 0, y: -1035, w: 1920, h: 1035 } });
  assert.deepEqual(space.pointToC3(defaultAnchor(screen!.visibleFrame, 1)), { x: 1720, y: 1035 }, 'the anchor stands on the taskbar');
  assert.deepEqual(space.rectFromC3({ x: 1356, y: 231, w: 540, h: 780 }), { x: 1356, y: -1011, w: 540, h: 780 });
  assert.deepEqual(space.pointFromC3({ x: 1720, y: 1035 }), { x: 1720, y: -1035 });
  assert.deepEqual(space.fromDip({ x: 100, y: 100, width: 200, height: 100 }), { x: 150, y: -300, w: 300, h: 150 });

  // The same placement as on a Mac, over C3's pixels: the anchor on the taskbar.
  const s = placer(space);
  try {
    s.link.hello();
    s.p.resetPosition();
    assert.deepEqual(s.link.take(), [{ v: 1, type: 'set_placement', x: 1720, y: 1035 }]);
  } finally {
    s.done();
  }
});

/** The two displays of the Windows tests in C3 (physical pixels, y down), with the helper's `stable_key` of each. */
const PRIMARY_C3 = { x: 0, y: 0, width: 1920, height: 1080 }, SECOND_C3 = { x: 1920, y: 0, width: 2560, height: 1440 };
const MONITOR_A = '\\\\?\\DISPLAY#DEL41B8#5&2a5d4b8&0&UID4352#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}';
const MONITOR_B = '\\\\?\\DISPLAY#GSM5B7F#5&2a5d4b8&0&UID4357#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}';
const screensList = (keys = [MONITOR_A, MONITOR_B]) => (): Promise<FakeAnswer> => Promise.resolve({ ok: true, result: { screens:
  [PRIMARY_C3, SECOND_C3].map((frame, i) => ({ display_id: 65537 + i, frame, visible: frame, scale: 1, primary: i === 0,
    stable_key: keys[i] })) } });

const NOT_SAVED = { read: () => [], write: () => {} };

/** One Windows launch over `dir`: Electron's ids of the two displays this time, and the helper's keys as `request` answers. */
async function windowsBoot(dir: string, ids: [number, number]) {
  const primary = display(ids[0], { x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 1920, height: 1040 });
  const second = display(ids[1], { x: 1920, y: 0, width: 2560, height: 1440 }, { x: 1920, y: 0, width: 2560, height: 1400 });
  const keys = new DisplayKeys(screensList(), () => {}, NOT_SAVED);
  await keys.read();
  const space = placementSpace({ getAllDisplays: () => [primary, second], getPrimaryDisplay: () => primary, dipToScreenRect: (_w, r) => r },
    'windows', keys);
  const link = new FakeLink();
  const p = new AvatarPlacer({ link, supportDir: dir, space, stayInPlace: () => false, keyIdle: () => 60, mainWindow: () => null,
    keepClearSources: () => [], log: () => {}, unitAt: () => 1 });
  p.start();
  /** On the second display: her anchor at (2500, 1400). */
  const play = () => {
    link.hello();
    link.message({ type: 'window_frame', frame: { x: 1920, y: 0, w: 2560, h: 1400 }, scale: 1, window_number: 7, display_id: 2 });
    link.message({ type: 'placement', x: 2500, y: 1400, scale: 1.25, display_id: 2, reason: 'drag' });
  };
  return { p, play };
}

test('Windows: across a restart, when Electron numbers the same displays anew, her place and last display come back', async () => {
  const t = tempDir();
  const boots: AvatarPlacer[] = [];
  try {
    const first = await windowsBoot(t.dir, [2779098405, 3546017221]);
    boots.push(first.p);
    first.play();
    assert.deepEqual(new PlacementFiles(t.dir).placements, { aster: { [MONITOR_B]: { x: 2500, y: -1400, scale: 1.25 } } });
    assert.deepEqual(readState(t.dir), { last_display: { aster: MONITOR_B }, fullscreen_scale: { aster: 1.25 } });

    const second = await windowsBoot(t.dir, [1182370851, 4019843157]);
    boots.push(second.p);
    assert.equal(second.p.launchPlacement('aster'), '2500.0,1400.0,1.250', 'her place on the second display');
  } finally {
    for (const p of boots) p.stop();
    t.done();
  }
});

test('displays that stand as they were saved have their keys before the helper answers; an answer that names them otherwise places her again', async () => {
  const frame = (r: { x: number; y: number; width: number; height: number }) => ({ x: r.x, y: r.y, w: r.width, h: r.height });
  const saved = [{ frame: frame(PRIMARY_C3), key: MONITOR_A }, { frame: frame(SECOND_C3), key: MONITOR_B }], now = saved.map((k) => k.frame);
  const boot = (answer: string[]) => {
    const written: unknown[] = [];
    let late = 0;
    const keys = new DisplayKeys(screensList(answer), () => {}, { read: () => saved, write: (k) => written.push(k) });
    return { keys, written, late: () => late, ready: (frames: { x: number; y: number; w: number; h: number }[]) => keys.ready(10, frames, () => { late += 1; }) };
  };
  const same = boot([MONITOR_A, MONITOR_B]);
  assert.equal(await same.ready(now), true);
  assert.equal(same.keys.at(now[1]!), MONITOR_B);
  await same.keys.read();
  assert.deepEqual([same.late(), same.written], [0, []]);
  const swapped = boot([MONITOR_B, MONITOR_A]);
  await swapped.ready(now);
  await swapped.keys.read();
  assert.deepEqual([swapped.late(), swapped.written.length, swapped.keys.at(now[1]!)], [1, 1, MONITOR_A]);
  const moved = boot([MONITOR_A, MONITOR_B]);
  assert.equal(await moved.ready([now[0]!, { ...now[1]!, y: -300 }]), false, 'waits for the helper');
  assert.equal(moved.keys.at(now[1]!), null);
});
