import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Display, Rectangle } from 'electron';
import { boxContains, type C3Message } from '../src/common/c3.ts';
import type { A2cMessage } from '../src/common/c3.generated.ts';
import { AnchorTracker } from '../src/common/desktop-anchor.ts';
import { DesktopFollow } from '../src/common/desktop-follow.ts';
import { avatarHovered } from '../src/common/desktop-hover.ts';
import { defaultAnchor, type Point, type ScreenInfo } from '../src/common/placement.ts';
import { PageSession } from '../src/common/page.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { opsContext } from './ops-context.ts';
import type { GroundLine } from '../src/common/avatar-resize.ts';
import { AvatarPlacer, type PlacementLink } from '../src/main/placement/controller.ts';
import { OffsetFile } from '../src/main/desktop/offsets.ts';
import { flushLogs } from '../src/main/log.ts';
import { wishFile } from '../src/main/component-wishes.ts';
import { forgetRemovedCharacter, readPlaces, readState, saveGround, saveLastCharacter } from '../src/main/placement/store.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { until } from './wait.ts';
import { DisplayKeys, dipRect, placementSpace, type PlacementSpace } from '../src/main/platform/screens.ts';
import type { CommandResult, LinkEvent } from '../src/main/renderer/link.ts';

const main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 70, w: 1440, h: 805 } };
const side: ScreenInfo = { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1055 } };
function tempDir(): { dir: string; done: () => Promise<void> } {
  const dir = mkdtempSync(join(tmpdir(), 'e2b-p-'));
  return { dir, done: async () => {
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  } };
}

test('one malformed place drops only itself; a file that is no JSON is set aside, so a save does not write over it', async () => {
  const t = tempDir();
  try {
    writeFileSync(join(t.dir, 'state.json'), '{"last_character":');
    assert.deepEqual(readPlaces(t.dir), {});
    saveLastCharacter(t.dir, 'aster');
    assert.equal(readFileSync(join(t.dir, 'state.json.unreadable'), 'utf8'), '{"last_character":');
    const si = { display: MONITOR_A, scale: 1, at: { [MONITOR_A]: { x: 5, y: 6 } } };
    writeFileSync(join(t.dir, 'state.json'), JSON.stringify({ last_character: 'aster',
      placement: { si: { ...si, at: { ...si.at, [MONITOR_B]: { x: 'left', y: 2 } } }, aster: { scale: 'big' } } }));
    assert.deepEqual(readPlaces(t.dir), { si });
    assert.equal(readState(t.dir).last_character, 'aster');
  } finally {
    await t.done();
  }
});

test('a save preserves an unreadable original when moving it aside failed', (t) => {
  const { dir, done } = tempDir();
  t.after(done);
  const files = ['state.json', 'offsets.json', 'component-wishes.json'].map((name) => join(dir, name));
  for (const file of files) {
    writeFileSync(file, '{"unfinished":');
    mkdirSync(`${file}.unreadable`);
  }
  saveLastCharacter(dir, 'aster');
  new OffsetFile(files[1]!, () => {}).set('bubble', { side: 'above', gap: 1, along: 2 });
  const wishes = wishFile(dir, () => {});
  wishes.write(wishes.read());
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), '{"unfinished":');
});

test('state.json keeps who was out, newest first and each once', async () => {
  const t = tempDir();
  try {
    for (const id of ['aster', 'birch', 'cedar', 'aster']) saveLastCharacter(t.dir, id);
    assert.deepEqual(readState(t.dir).recent_characters, ['aster', 'cedar', 'birch']);
    forgetRemovedCharacter(t.dir, ['aster', 'birch']);
    assert.deepEqual(readState(t.dir), { last_character: 'aster', recent_characters: ['aster', 'birch'] });
    forgetRemovedCharacter(t.dir, ['birch']);
    assert.deepEqual(readState(t.dir), { recent_characters: ['birch'] });
  } finally {
    await t.done();
  }
});

test('a state.json that cannot be read now is not written over', { skip: process.platform === 'win32' && 'no file modes' }, async () => {
  const t = tempDir(), path = join(t.dir, 'state.json');
  try {
    saveLastCharacter(t.dir, 'aster');
    chmodSync(path, 0);
    saveGround(t.dir, 'aster', 5);
    chmodSync(path, 0o600);
    assert.equal(readState(t.dir).last_character, 'aster');
  } finally {
    await t.done();
  }
});

/** A HostLink stand-in: records what the placement sends. */
class FakeLink implements PlacementLink {
  capabilities = ['keep_clear'];
  connected = true;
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
  hello(): void { this.emit({ kind: 'hello', hello: { v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 3, capabilities: [] } }); }
  send(m: C3Message): boolean { this.sent.push(m); return true; }
  /** What the next set_placement is answered; `ok` without one. */
  readonly answers: CommandResult[] = [];
  sendSetPlacement(p: { x?: number; y?: number; scale?: number; ground?: number }, onResult?: (r: CommandResult) => void): boolean {
    if (!this.connected) return false;
    this.sent.push({ v: 1, type: 'set_placement', ...p });
    onResult?.(this.answers.shift() ?? { ok: true });
    return true;
  }
  take(): C3Message[] { return this.sent.splice(0); }
}

function placer(space: PlacementSpace, unitAt: (p: Point) => number = () => 1, keyIdle = () => 60) {
  const t = tempDir(), link = new FakeLink(), lines: (GroundLine | null)[] = [];
  const p = new AvatarPlacer({ link, supportDir: t.dir, space, stayInPlace: () => false, keyIdle, unitAt,
    mainWindow: () => main.visibleFrame, keepClearSources: () => [], groundChanged: (g) => { lines.push(g); }, log: () => {} });
  p.start();
  return { p, link, lines, dir: t.dir, done: () => { p.stop(); return t.done(); } };
}

test('地面高度: saved per character on 完成, told to every new renderer and at every switch, again after a busy one', async () => {
  const s = placer({ fromDip: () => ({ x: 0, y: 0, w: 0, h: 0 }), rectFromC3: (r) => r, rectToC3: (r) => r, pointFromC3: (p) => p,
    pointToC3: (p) => p, displayFromC3: (id) => id, displayKey: String, rectToHelper: (r) => r, screens: () => [main, side] });
  const grounds = () => s.link.take().flatMap((m) => (m.ground === undefined ? [] : [m.ground]));
  try {
    s.link.hello();
    assert.deepEqual(grounds(), [], 'nothing saved: the renderer keeps its own line');
    s.p.resizePreview(1, 64);
    assert.deepEqual([grounds(), readState(s.dir).ground], [[64], undefined], 'a live line is not saved');
    s.p.resizeCommit(1, 80);
    assert.deepEqual([grounds(), readState(s.dir).ground], [[80], { aster: 80 }]);
    s.link.answers.push({ ok: false, reason: 'busy' });
    s.link.hello();
    assert.deepEqual(grounds(), [80]);
    await until(2, () => s.link.sent.length > 0);
    assert.deepEqual(grounds(), [80]);
    // A size chosen while a size and a line wait to be sent again is not undone by them.
    s.link.answers.push({ ok: false, reason: 'busy' });
    s.p.resizeCommit(1.4, 80);
    await s.p.setScale(0.8);
    s.link.take();
    await until(2, () => s.link.sent.length > 0);
    assert.deepEqual(s.link.take(), [{ v: 1, type: 'set_placement', ground: 80 }]);
    for (const [character, ground] of [['birch', 0], ['aster', 80]] as const) {
      s.link.currentCharacter = character;
      s.link.message({ type: 'character_changed', id: character });
      assert.deepEqual(grounds(), [ground]);
    }
  } finally {
    await s.done();
  }
});

test('地面高度 from 设置: refused without her figure, else kept within her screen, sent, saved, and told to the pages', async () => {
  const screens = [main, side];
  const s = placer({ fromDip: () => ({ x: 0, y: 0, w: 0, h: 0 }), rectFromC3: (r) => r, rectToC3: (r) => r, pointFromC3: (p) => p,
    pointToC3: (p) => p, displayFromC3: (id) => id, displayKey: String, rectToHelper: (r) => r, screens: () => screens },
  (p) => boxContains(side.frame, p) ? 2 : 1);
  const set = registry(opsContext(s.dir, { avatar: {} as OpsContext['avatar'], placement: s.p })).get('avatar.setGround')!;
  const page = {} as PageSession;
  const max = main.visibleFrame.h / 3;
  try {
    s.link.hello();
    await assert.rejects(async () => set([60], page), { code: 'failed' });
    s.link.message({ type: 'placement', x: 700, y: 70, scale: 0.5, display_id: 1 });
    assert.deepEqual(s.lines.at(-1), { at: 0, min: -160, max });
    s.link.take();
    await set([60], page);
    assert.deepEqual([s.link.take().map((m) => m.ground), readState(s.dir).ground, s.lines.at(-1)?.at], [[60], { aster: 60 }, 60]);
    await set([-900], page);
    assert.deepEqual([readState(s.dir).ground, s.lines.at(-1)?.at], [{ aster: -160 }, -160]);
    // Her feet are below the second display. The panel and the figure it outlines stay on it at its 200% DPI.
    s.link.message({ type: 'placement', x: 2200, y: -120, scale: 1, display_id: 2, reason: 'drag' });
    const start = s.p.resizeStart()!;
    assert.deepEqual([start.visible, start.frame.w, s.lines.at(-1)?.min], [side.visibleFrame, 1080, -side.visibleFrame.h / 6]);
    screens.pop();
    assert.deepEqual(s.p.resizeStart()?.visible, main.visibleFrame);
  } finally {
    await s.done();
  }
});

test('地面高度 from 设置 reports a refused line or exhausted retries and accepts a later retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const s = placer({ fromDip: () => main.frame, rectFromC3: (r) => r, rectToC3: (r) => r, pointFromC3: (p) => p,
    pointToC3: (p) => p, displayFromC3: (id) => id, displayKey: String, rectToHelper: (r) => r, screens: () => [main] });
  t.after(s.done);
  s.link.hello();
  s.link.message({ type: 'placement', x: 700, y: 70, scale: 1, display_id: 1 });
  const op = registry(opsContext(s.dir, { placement: s.p })).get('avatar.setGround')!;
  const set = async () => op([60], new PageSession(() => {}));
  s.link.answers.push({ ok: false, reason: 'invalid' });
  await assert.rejects(set(), { code: 'failed', detail: /高度/ });
  s.link.answers.push(...Array(61).fill({ ok: false, reason: 'busy' }));
  const busy = set();
  for (let elapsed = 0; elapsed < 30_000; elapsed += 500) t.mock.timers.tick(500);
  await assert.rejects(busy, { code: 'failed', detail: /高度/ });
  s.link.answers.push({ ok: false, reason: 'unsupported' });
  const retry = set();
  t.mock.timers.tick(500);
  await retry;
  assert.deepEqual(readState(s.dir).ground, { aster: 60 });
  const replies: ((r: CommandResult) => void)[] = [];
  s.link.sendSetPlacement = (_p, answer) => { replies.push(answer!); return true; };
  const first = set(), latest = set();
  replies[0]!({ ok: true });
  replies[1]!({ ok: false, reason: 'invalid' });
  await first;
  await assert.rejects(latest, { code: 'failed', detail: /高度/ });
});

test('a hidden character stops polling for idle input until she is shown again', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  let reads = 0, units = 0;
  const s = placer({ fromDip: () => main.frame, rectFromC3: (r) => r, rectToC3: (r) => r, pointFromC3: (p) => p,
    pointToC3: (p) => p, displayFromC3: (id) => id, displayKey: String, rectToHelper: (r) => r, screens: () => [main] },
  () => { units++; return 1; }, () => ++reads);
  t.after(s.done);
  s.link.hello();
  s.p.keepClearOfMain(true);
  s.link.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [100, 100], b: [100, 200], r: 40 }] });
  t.mock.timers.tick(100);
  t.mock.timers.tick(1500);
  assert.equal(s.link.take()[0]?.kind, 'dialog');
  s.link.hidden = true;
  t.mock.timers.tick(100);
  const hidden = [reads, units];
  t.mock.timers.tick(1000);
  assert.deepEqual(s.link.take(), [{ v: 1, type: 'keep_clear', id: null }]);
  assert.deepEqual([reads, units], hidden);
  s.link.hidden = false;
  s.link.hello();
  t.mock.timers.tick(100);
  assert.ok(reads > hidden[0]!);
});

test('an outline that does not change stays good while her renderer is heard, for her buttons and her bubbles', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now * 1000);
  const s = placer({ fromDip: () => ({ x: 0, y: 0, w: 0, h: 0 }), rectFromC3: (r) => r, rectToC3: (r) => r, pointFromC3: (p) => p,
    pointToC3: (p) => p, displayFromC3: (id) => id, displayKey: String, rectToHelper: (r) => r, screens: () => [main] });
  const anchor = new AnchorTracker();
  const seen = () => [avatarHovered({ ...s.p.hoverSample({ x: 100, y: 150 }, 0), hidden: false, clickThroughAll: false, switching: false,
    buttonsDown: false, pointerOnHer: false }),
  anchor.update({ ...s.p.anchorSample(), placement: null, hidden: false, frontFullscreen: false, screens: [main] }).stalled];
  try {
    s.link.hello();
    s.link.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [100, 100], b: [100, 200], r: 40 }] });
    for (now = 0.9; now < 6; now += 1) {
      s.link.message({ type: 'heartbeat', frames: 1, render: 'idle' });
      now += 0.9;
      assert.deepEqual(seen(), [true, false], `at ${now} s`);
      now -= 0.9;
    }
    now += 3;
    assert.deepEqual(seen(), [false, true], 'no heartbeat any more');
  } finally {
    await s.done();
  }
});

test('in the half-body view the bubble and the buttons stand by her head, whatever her legs do below the screen', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now * 1000);
  const screen: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 0, y: 40, w: 1920, h: 1040 } };
  const s = placer({ fromDip: () => ({ x: 0, y: 0, w: 0, h: 0 }), rectFromC3: (r) => r, rectToC3: (r) => r, pointFromC3: (p) => p,
    pointToC3: (p) => p, displayFromC3: (id) => id, displayKey: String, rectToHelper: (r) => r, screens: () => [screen] });
  /** Her head is at x 877 to 1041; the buttons clear her chest too. */
  const beside = (kind: 'bubble' | 'dock', width: number, reach: number) => {
    const at: number[] = [];
    const follow = new DesktopFollow({ [kind]: { isShown: true, isFrozen: false, isKey: false, isDragging: false, contentSize: { w: width, h: 200 },
      cardInsets: { left: 0, right: 0, top: 0, bottom: 0 }, clicks: [], frame: null, move: (f: { x: number }) => { at.push(f.x); }, pushAnchor() {}, takeKey() {}, releaseKey() {} } },
    () => {}, () => {}, () => {}, { get: () => null, set() {}, clear() {} }, () => 1);
    for (let i = 0; i < 60; i++) {
      // Her head comes up into the view, whose first reports have no share for her face.
      if (i % 8 === 0) s.link.message({ type: 'hit_capsules', space: 'window', visual: [632, 0, 656, 616], head: [959, i ? 358 : 258, 82],
        capsules: [{ a: [957, 340], b: [961, 376], r: 82 }, { a: [840, -750], b: [840, 100], r: 138 }, { a: [1080, -750], b: [1080, 100], r: 138 }] });
      follow.bust = { face: i < 10 ? null : [0.25, 0.69] };
      now += 1 / 60;
      follow.tick({ ...s.p.anchorSample(), hidden: false, frontFullscreen: false, screens: [screen],
        placement: { x: 690, y: 60, w: 540, h: 780 } }, { x: 0, y: 0 });
    }
    const gaps = at.map((x) => Math.max(877 - (x + width), x - 1041));
    assert.ok(gaps.length > 0 && gaps.every((gap) => gap > 0 && gap < reach), `${kind}: ${gaps}`);
  };
  try {
    s.link.hello();
    s.link.message({ type: 'window_frame', frame: { x: 0, y: 40, w: 1920, h: 1040 }, scale: 1, window_number: 1, display_id: 1 });
    beside('bubble', 380, 60);
    beside('dock', 180, 160);
  } finally {
    await s.done();
  }
});

test('a size she did not take is not kept: the same one goes out again', async () => {
  const s = placer({ fromDip: () => ({ x: 0, y: 0, w: 0, h: 0 }), rectFromC3: (r) => r, rectToC3: (r) => r, pointFromC3: (p) => p,
    pointToC3: (p) => p, displayFromC3: (id) => id, displayKey: String, rectToHelper: (r) => r, screens: () => [main] });
  const call = registry(opsContext(s.dir, { avatar: {} as OpsContext['avatar'], placement: s.p })).get('avatar.setScale')!;
  const set = async () => call([1.5], new PageSession(() => {}));
  try {
    s.link.message({ type: 'placement', x: 0, y: 0, scale: 1, display_id: 1 });
    s.link.connected = false;
    await assert.rejects(set);
    s.link.connected = true;
    s.link.answers.push({ ok: false, reason: 'busy' });
    await assert.rejects(set);
    await set();
    assert.deepEqual(s.link.take(), [1.5, 1.5].map((scale) => ({ v: 1, type: 'set_placement', scale })));
  } finally {
    await s.done();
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

test('Windows: DIPs go to physical pixels by dipToScreenRect, then y up; C3 (physical, y down) maps to the same space', async () => {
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
    await s.done();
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

/** One launch over `dir`: Electron's ids of the two displays this time, and the helper's keys as `request` answers. */
async function boot(dir: string, ids: [number, number], platform: 'mac' | 'windows' = 'windows', answered = true) {
  const primary = display(ids[0], { x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 1920, height: 1040 });
  const second = display(ids[1], { x: 1920, y: 0, width: 2560, height: 1440 }, { x: 1920, y: 0, width: 2560, height: 1400 });
  const names = [MONITOR_A, MONITOR_B];
  const keys = new DisplayKeys(screensList(names), () => {}, NOT_SAVED);
  if (answered) await keys.read();
  const space = placementSpace({ getAllDisplays: () => [primary, second], getPrimaryDisplay: () => primary, dipToScreenRect: (_w, r) => r },
    platform, keys);
  const link = new FakeLink();
  const p = new AvatarPlacer({ link, supportDir: dir, space, stayInPlace: () => false, keyIdle: () => 60, mainWindow: () => null,
    keepClearSources: () => [], groundChanged: () => {}, log: () => {}, unitAt: () => 1 });
  p.start();
  /** On the second display: her anchor at (2500, 1400). */
  const play = () => {
    link.hello();
    link.message({ type: 'window_frame', frame: { x: 1920, y: 0, w: 2560, h: 1400 }, scale: 1, window_number: 7, display_id: 2 });
    link.message({ type: 'placement', x: 2500, y: 1400, scale: 1.25, display_id: 2, reason: 'drag' });
  };
  return { p, link, play, swap: () => { names.reverse(); return keys.read(); } };
}

test('macOS: places state.json keeps by display number move to the displays\' own keys, and stay when the numbers change', async () => {
  const t = tempDir();
  const boots: AvatarPlacer[] = [];
  try {
    writeFileSync(join(t.dir, 'state.json'), JSON.stringify({ last_character: 'aster', ground: { aster: 80 }, placement: {
      aster: { display: '2', scale: 1.25, at: { 1: { x: 900, y: 40 }, 2: { x: 2500, y: 100 }, 26: { x: 7, y: 7 } } },
      birch: { display: '2', scale: 1.5, at: { 2: { x: 3000, y: 5 } } } } }));
    const first = await boot(t.dir, [1, 2], 'mac');
    boots.push(first.p);
    assert.equal(first.p.launchPlacement('aster'), '2500.0,100.0,1.250');
    assert.equal(first.p.launchPlacement('birch'), '3000.0,5.0,1.500');
    first.link.hello();
    first.link.message({ type: 'placement', x: 2600, y: 100, scale: 1.4, display_id: 2, reason: 'drag' });
    const { placement, ...others } = readState(t.dir);
    assert.deepEqual((placement as Record<string, unknown>).aster,
      { display: MONITOR_B, scale: 1.4, at: { [MONITOR_A]: { x: 900, y: 40 }, [MONITOR_B]: { x: 2600, y: 100 } } });
    assert.deepEqual(others, { last_character: 'aster', ground: { aster: 80 } });

    const second = await boot(t.dir, [5, 1], 'mac');
    boots.push(second.p);
    assert.equal(second.p.launchPlacement('aster'), '2600.0,100.0,1.400', 'the second display, now number 1');
  } finally {
    for (const p of boots) p.stop();
    await t.done();
  }
});

test('Windows: across a restart, when Electron numbers the same displays anew, her place and last display come back', async () => {
  const t = tempDir();
  const boots: AvatarPlacer[] = [];
  try {
    const first = await boot(t.dir, [2779098405, 3546017221]);
    boots.push(first.p);
    first.play();
    assert.deepEqual(readState(t.dir), { placement: { aster: { display: MONITOR_B, scale: 1.25, at: { [MONITOR_B]: { x: 2500, y: -1400 } } } } });

    const second = await boot(t.dir, [1182370851, 4019843157]);
    boots.push(second.p);
    assert.equal(second.p.launchPlacement('aster'), '2500.0,1400.0,1.250', 'her place on the second display');
    await second.swap();
    assert.equal(second.p.launchPlacement('aster'), '580.0,1040.0,1.250', 'the same place above the bottom of B, now primary');
    second.link.hello();
    second.p.placeAgain();
    assert.deepEqual(second.link.take(), [{ v: 1, type: 'set_placement', x: 580, y: 1040, scale: 1.25 }]);

    const early = await boot(t.dir, [1182370851, 4019843157], 'windows', false);
    boots.push(early.p);
    assert.notEqual(early.p.launchPlacement('aster'), null, 'a saved place is known before the helper answers, so the launch waits for the keys');
    assert.equal(early.p.launchPlacement('birch'), null, 'no saved place: nothing to wait for');
  } finally {
    for (const p of boots) p.stop();
    await t.done();
  }
});

test('displays that stand as they were saved have their keys before the helper answers; an answer that names them otherwise places her again', async () => {
  const frame = (r: { x: number; y: number; width: number; height: number }) => ({ x: r.x, y: r.y, w: r.width, h: r.height });
  const saved = [{ frame: frame(PRIMARY_C3), key: MONITOR_A }, { frame: frame(SECOND_C3), key: MONITOR_B }], now = saved.map((k) => k.frame);
  const launch = (answer: string[]) => {
    const written: unknown[] = [], lines: string[] = [];
    let late = 0;
    const keys = new DisplayKeys(screensList(answer), (line) => lines.push(line), { read: () => saved, write: (k) => written.push(k) });
    return { keys, written, lines, late: () => late, ready: (frames: { x: number; y: number; w: number; h: number }[]) => keys.ready(10, frames, () => { late += 1; }) };
  };
  const same = launch([MONITOR_A, MONITOR_B]);
  assert.equal(await same.ready(now), true);
  assert.equal(same.keys.at(now[1]!), MONITOR_B);
  await same.keys.read();
  assert.deepEqual([same.late(), same.written], [0, []]);
  // Windows can keep the desktop bounds but report no active monitor paths while a display sleeps.
  const waking: string[] = [];
  const swapped = launch(waking);
  await swapped.ready(now);
  await swapped.keys.read();
  await swapped.keys.read();
  assert.deepEqual([swapped.late(), swapped.written, swapped.keys.at(now[1]!)], [0, [], MONITOR_B]);
  waking.push(MONITOR_B, MONITOR_A);
  await swapped.keys.read();
  assert.deepEqual([swapped.late(), swapped.written.length, swapped.keys.at(now[1]!)], [1, 1, MONITOR_A]);
  await swapped.keys.read();
  assert.deepEqual(swapped.lines.filter((line) => line.endsWith('no stable key')), ['PLACEMENT 2 of 2 displays have no stable key', 'PLACEMENT 0 of 2 displays have no stable key'],
    'told once each time the number changes');
  const moved = launch([MONITOR_A, MONITOR_B]);
  assert.equal(await moved.ready([now[0]!, { ...now[1]!, y: -300 }]), false, 'waits for the helper');
  assert.equal(moved.keys.at(now[1]!), null);
  const names: string[] = [];
  const early = launch(names);
  await early.keys.read();
  assert.equal(await early.ready(now), true);
  assert.equal(early.keys.at(now[1]!), MONITOR_B);
  names.push(MONITOR_A, MONITOR_B);
  await early.keys.read();
  assert.deepEqual([early.late(), early.written], [0, []]);
});
