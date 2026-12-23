// Where the avatar stands (src/common/placement.ts, src/common/keepclear.ts, src/main/placement/, src/main/platform/screens.ts).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Display, Rectangle } from 'electron';
import type { C3Message } from '../src/common/c3.ts';
import type { A2cMessage } from '../src/common/c3.generated.ts';
import { KEEP_CLEAR, keepClearId, type KeepClearKind, type KeepClearRect, KeepClearState } from '../src/common/keepclear.ts';
import { defaultAnchor, type DisplayKey, launchDisplay, type Point, type Rect, type ScreenInfo } from '../src/common/placement.ts';
import { flushLogs } from '../src/main/log.ts';
import { AvatarPlacer, type PlacementLink } from '../src/main/placement/controller.ts';
import { nextTraceEpoch, PlacementFiles, readState, saveLastCharacter } from '../src/main/placement/store.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { DisplayKeys, placementSpace, type PlacementSpace } from '../src/main/platform/screens.ts';
import type { CommandResult, LinkEvent } from '../src/main/renderer/link.ts';

const main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 70, w: 1440, h: 805 } };
const side: ScreenInfo = { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1055 } };
/** macOS's display key: the display id. */
const byId: DisplayKey = (id) => id;

function tempDir(prefix = 'e2b-p-'): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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
    assert.equal(launchDisplay(state, 'si', [{ ...main, id: 11 }, { ...side, id: 22 }], byId)?.id, 22);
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

test('a malformed file reads as empty, all or nothing, and moves to <name>.unreadable before a save', async () => {
  const t = tempDir();
  try {
    writeFileSync(join(t.dir, 'placements.json'), '[');
    writeFileSync(join(t.dir, 'placements.json.unreadable'), 'older');
    const files = new PlacementFiles(t.dir);
    assert.deepEqual(files.placements, {});
    assert.equal(readFileSync(join(t.dir, 'placements.json.unreadable'), 'utf8'), '[');
    files.recordPlacement('aster', 1, { x: 1, y: 2, scale: 1 });
    assert.deepEqual(new PlacementFiles(t.dir).placements, { aster: { 1: { x: 1, y: 2, scale: 1 } } });
    assert.equal(readFileSync(join(t.dir, 'placements.json.unreadable'), 'utf8'), '[');
    await flushLogs();
    const log = readFileSync(join(t.dir, 'logs', 'companion.log'), 'utf8');
    assert.match(log, /PLACEMENT unreadable placements\.json moved to placements\.json\.unreadable\n/);
  } finally {
    await flushLogs();
    t.done();
  }
});

test('a state.json that does not parse moves to state.json.unreadable with its bytes, once, and the next save writes a valid one', async () => {
  const t = tempDir();
  try {
    writeFileSync(join(t.dir, 'state.json'), '{');
    assert.equal(nextTraceEpoch(t.dir, 5000), 5000);
    assert.equal(readFileSync(join(t.dir, 'state.json.unreadable'), 'utf8'), '{');
    assert.deepEqual(JSON.parse(readFileSync(join(t.dir, 'state.json'), 'utf8')), { trace_epoch: 5000 });
    saveLastCharacter(t.dir, 'aster');
    assert.deepEqual(readState(t.dir), { trace_epoch: 5000, last_character: 'aster' });
    assert.equal(readFileSync(join(t.dir, 'state.json.unreadable'), 'utf8'), '{');
    await flushLogs();
    const log = readFileSync(join(t.dir, 'logs', 'companion.log'), 'utf8');
    assert.equal(log.match(/PLACEMENT unreadable state\.json moved to state\.json\.unreadable\n/g)?.length, 1, log);
  } finally {
    await flushLogs();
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

const identity: Omit<PlacementSpace, 'screens'> = { fromDip: () => ({ x: 0, y: 0, w: 0, h: 0 }), rectFromC3: (r) => r, rectToC3: (r) => r,
  pointFromC3: (p) => p, pointToC3: (p) => p, displayFromC3: (id) => id, displayKey: byId };

/** `unitAt`: the placement units per point at a placement space point; 1 (macOS) without it. */
function placer(screens: ScreenInfo[] = [main, side],
  extra: { mainWindow?: () => Rect | null; space?: PlacementSpace; keepClearSources?: () => KeepClearRect[]; unitAt?: (p: Point) => number;
    /** Writes the support dir's files before the placer reads them. */
    seed?: (dir: string) => void } = {}) {
  const t = tempDir(), link = new FakeLink(), clock = { now: 0 }, logs: string[] = [];
  extra.seed?.(t.dir);
  const space = extra.space ?? { ...identity, screens: () => screens };
  const p = new AvatarPlacer({ link, supportDir: t.dir, space, stayInPlace: () => false, keyIdle: () => 60, unitAt: extra.unitAt ?? (() => 1),
    mainWindow: extra.mainWindow ?? (() => null), log: (l) => logs.push(l), clock: () => clock.now,
    ...(extra.keepClearSources && { keepClearSources: extra.keepClearSources }) });
  p.start();
  const windowFrame = (f: Rect, display = 1) => link.message({ type: 'window_frame', frame: f, scale: 2, window_number: 7, display_id: display });
  return { p, link, dir: t.dir, clock, logs, windowFrame, done: () => { p.stop(); t.done(); } };
}

test('HostLink onDragging: anchorSample is dragging from a begin to its end, and not after the link drops mid-drag', () => {
  const s = placer();
  try {
    s.link.hello();
    assert.equal(s.p.anchorSample().dragging, false);
    s.link.message({ type: 'drag', phase: 'begin' });
    assert.equal(s.p.anchorSample().dragging, true);
    s.link.message({ type: 'drag', phase: 'end' });
    assert.equal(s.p.anchorSample().dragging, false);
    s.link.message({ type: 'drag', phase: 'begin' });
    s.link.emit({ kind: 'lost', reason: 'eof' });
    assert.equal(s.p.anchorSample().dragging, false);
  } finally {
    s.done();
  }
});

test('地面高度: live as set_placement {ground}, saved per character on 完成, sent on every connect and switch, again after busy or unsupported', () => {
  const s = placer();
  try {
    s.link.hello();
    assert.deepEqual(s.link.take(), [], 'nothing saved: the renderer keeps its own line');
    s.windowFrame({ x: 0, y: 0, w: 1440, h: 900 });
    s.link.take();
    s.p.resizeGround(64);
    assert.deepEqual(s.link.take(), [{ v: 1, type: 'set_placement', ground: 64 }]);
    assert.equal(readState(s.dir).ground, undefined, 'a live line is not saved');
    s.p.resizeCommit(1, 80);
    assert.deepEqual(s.link.take().filter((m) => m.ground !== undefined), [{ v: 1, type: 'set_placement', ground: 80 }]);
    assert.deepEqual(readState(s.dir).ground, { aster: 80 });
    assert.equal(s.p.resizeStart()?.ground, 80);

    // A new renderer is told the saved line; one that is mid-drag or has no frame yet is told again 0.5 s later.
    s.link.answers.push({ ok: false, reason: 'busy' }, { ok: false, reason: 'unsupported' });
    s.link.hello();
    assert.deepEqual(s.link.take(), [{ v: 1, type: 'set_placement', ground: 80 }]);
    s.clock.now = 0.4;
    s.p.tick();
    assert.deepEqual(s.link.take(), []);
    s.clock.now = 0.5;
    s.p.tick();
    s.clock.now = 1;
    s.p.tick();
    assert.deepEqual(s.link.take(), [{ v: 1, type: 'set_placement', ground: 80 }, { v: 1, type: 'set_placement', ground: 80 }]);
    s.clock.now = 2;
    s.p.tick();
    assert.deepEqual(s.link.take(), [], 'accepted');
    // Any other refusal, or a newer line meanwhile, is not sent again.
    s.link.answers.push({ ok: false, reason: 'invalid' });
    s.p.resizeGround(10);
    s.link.answers.push({ ok: false, reason: 'busy' });
    s.p.resizeGround(20);
    s.p.resizeGround(30);
    s.link.take();
    s.clock.now = 5;
    s.p.tick();
    assert.deepEqual(s.link.take(), []);

    // A switch tells the renderer the new character's line, the bottom when it has none saved.
    s.link.currentCharacter = 'birch';
    s.link.message({ type: 'character_changed', id: 'birch' });
    assert.deepEqual(s.link.take().filter((m) => m.type === 'set_placement'), [{ v: 1, type: 'set_placement', ground: 0 }]);
    s.link.currentCharacter = 'aster';
    s.link.message({ type: 'character_changed', id: 'aster' });
    assert.deepEqual(s.link.take().filter((m) => m.type === 'set_placement'), [{ v: 1, type: 'set_placement', ground: 80 }]);
  } finally {
    s.done();
  }
});

const body: Rect = { x: 100, y: 100, w: 40, h: 140 };
const field: KeepClearRect = { kind: 'text_input', frame: { x: 90, y: 150, w: 200, h: 24 } };
const away: KeepClearRect = { kind: 'text_input', frame: { x: 600, y: 600, w: 200, h: 24 } };
const kc = (kind: KeepClearKind, x: number, y: number, w = 20, h = 20): KeepClearRect => ({ kind, frame: { x, y, w, h } });
const sentId = (o: ReturnType<KeepClearState['update']>) => (o !== null && o !== 'drop' ? o.send.id : null);

test('keep clear: settle, typing pause, each id once, cooldown, dialog skips it, drop, block, margin, priority', () => {
  let s = new KeepClearState();
  assert.equal(s.update([field], body, Infinity, false, 0, 1), null);
  assert.equal(s.update([field], body, Infinity, false, 1.1, 1), null);
  const first = s.update([field], body, Infinity, false, 1.2, 1);
  assert.deepEqual(first, { send: { id: 'kc-f1f8795945d43932', kind: 'text_input', rects: [field.frame] } }, "Swift's id for this hit");
  assert.equal(s.update([field], body, Infinity, false, 20, 1), null);
  assert.equal(s.update([away], body, Infinity, false, 21, 1), 'drop');
  assert.equal(s.update([field], body, Infinity, false, 40, 1), null, 'waits settle after drop');
  assert.deepEqual(s.update([field], body, Infinity, false, 41.2, 1), first, 'sentIds cleared on drop so the same id sends again after settle');

  // Urgent targets (dialog, banner) are not blocked by keyIdle, while non-urgent targets are.
  s = new KeepClearState();
  assert.equal(s.update([field], body, 0.1, false, 0, 1), null);
  assert.equal(s.update([field], body, 1.4, false, 1.4, 1), null);
  assert.notEqual(sentId(s.update([field], body, 1.5, false, 1.5, 1)), null, 'the first tick after the pause');
  const urgentDlg = kc('dialog', 110, 110);
  s = new KeepClearState();
  assert.equal(s.update([urgentDlg], body, 0.1, false, 0, 1), null);
  assert.equal(sentId(s.update([urgentDlg], body, 0.1, false, 1.2, 1)), keepClearId([urgentDlg], 1), 'urgent dialog ignores keyIdle');

  s = new KeepClearState();
  s.update([field], body, Infinity, false, 0, 1);
  s.update([field], body, Infinity, false, 1.2, 1);
  const moved = kc('text_input', 90, 200, 200, 24);
  assert.equal(s.update([moved], body, Infinity, false, 9.1, 1), null, 'within 8 s of the last send');
  assert.notEqual(sentId(s.update([moved], body, Infinity, false, 9.2, 1)), null);
  const dialog = s.update([moved, kc('dialog', 110, 110)], body, Infinity, false, 10.5, 1);
  assert.equal(dialog !== null && dialog !== 'drop' && dialog.send.kind, 'dialog', 'a dialog skips the cooldown');

  s = new KeepClearState();
  s.update([field], body, Infinity, false, 0, 1);
  s.update([field], body, Infinity, false, 1.2, 1);
  assert.equal(s.update([field], body, Infinity, true, 1.3, 1), 'drop');
  assert.equal(s.update([field], body, Infinity, true, 1.4, 1), null);
  assert.equal(s.update([field], null, Infinity, false, 1.5, 1), null, 'nothing to drop again; no body is no hit');

  const near = new KeepClearState(), far = new KeepClearState();
  near.update([kc('control', 147, 150)], body, Infinity, false, 0, 1);
  assert.notEqual(sentId(near.update([kc('control', 147, 150)], body, Infinity, false, 1.2, 1)), null, '7 pt off is within the margin');
  far.update([kc('control', 149, 150)], body, Infinity, false, 0, 1);
  assert.equal(far.update([kc('control', 149, 150)], body, Infinity, false, 1.2, 1), null);

  const order: KeepClearKind[] = ['dialog', 'banner', 'caret', 'text_input', 'ime', 'control', 'near_clicks', 'video', 'game'];
  order.forEach((kind, i) => {
    const one = new KeepClearState(), rects = order.slice(i).reverse().map((k) => kc(k, 110, 110));
    one.update(rects, body, Infinity, false, 0, 1);
    const out = one.update(rects, body, Infinity, false, 1.2, 1);
    assert.equal(out !== null && out !== 'drop' && out.send.kind, kind);
  });
  const video = new KeepClearState(), screen = kc('video', 0, 0, 1920, 1080), over = kc('dialog', 90, 120, 300, 200);
  video.update([screen, over], body, Infinity, false, 0, 1);
  assert.deepEqual(video.update([screen, over], body, Infinity, false, 1.2, 1), { send: { id: keepClearId([screen, over], 1), kind: 'dialog', rects: [over.frame] } });
  assert.equal(KEEP_CLEAR.maxRects, 8);
  assert.equal(keepClearId([kc('dialog', 100, 200, 1385, 770), kc('caret', -48, -16, 2, 18)], 1), 'kc-eca86e5813b793c3', 'halves round away from 0');
});

test('avatar.keepClearOfMain: the main window over her body goes out as a dialog after 1.2 s, and its end drops it', () => {
  let shown: Rect | null = { x: 50, y: 50, w: 600, h: 400 };
  const s = placer([main, side], { mainWindow: () => shown });
  try {
    s.link.hello();
    s.windowFrame({ x: 0, y: 0, w: 1440, h: 875 });
    s.link.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [120, 110], b: [120, 230], r: 10 }] });
    s.p.tick();
    s.clock.now = 2;
    s.p.tick();
    assert.deepEqual(s.link.take(), [], 'off');
    s.p.keepClearOfMain(true);
    // The sources are read every 0.25 s: the main window counts from the next read.
    s.p.tick();
    s.clock.now = 2.25;
    s.p.tick();
    s.clock.now = 3.4;
    s.p.tick();
    assert.deepEqual(s.link.take(), []);
    s.clock.now = 3.45;
    s.p.tick();
    const [sent] = s.link.take();
    assert.deepEqual({ ...sent, id: '' }, { v: 1, type: 'keep_clear', id: '', kind: 'dialog', rects: [{ x: 50, y: 50, w: 600, h: 400 }] });
    assert.match(String(sent!.id), /^kc-[0-9a-f]{16}$/);
    shown = null;
    s.clock.now = 4;
    s.p.tick();
    assert.deepEqual(s.link.take(), [{ v: 1, type: 'keep_clear', id: null }], 'the window went: the request is dropped');
    s.p.keepClearOfMain(false);
    s.p.tick();
    assert.deepEqual(s.link.take(), []);

    shown = { x: 50, y: 50, w: 600, h: 400 };
    s.p.keepClearOfMain(true);
    s.link.capabilities = ['placement'];
    for (const t of [20, 22, 24]) {
      s.clock.now = t;
      s.p.tick();
    }
    assert.deepEqual(s.link.take(), [], 'not without the renderer listing keep_clear');
  } finally {
    s.done();
  }
});

const display = (id: number, bounds: Rectangle, workArea: Rectangle) => ({ id, bounds, workArea }) as unknown as Display;

test('macOS: Electron DIPs (y down from the primary top-left) are AppKit points (y up from its bottom-left), the primary first', () => {
  const primary = display(1, { x: 0, y: 0, width: 1440, height: 900 }, { x: 0, y: 25, width: 1440, height: 805 });
  const right = display(2, { x: 1440, y: -180, width: 1920, height: 1080 }, { x: 1440, y: -155, width: 1920, height: 1055 });
  const space = placementSpace({ getAllDisplays: () => [right, primary], getPrimaryDisplay: () => primary }, 'mac');
  assert.deepEqual(space.screens(), [main, side]);
  assert.deepEqual(space.fromDip({ x: 100, y: 100, width: 1385, height: 770 }), { x: 100, y: 30, w: 1385, h: 770 });
  const r = { x: 3, y: 4, w: 5, h: 6 };
  assert.deepEqual([space.rectFromC3(r), space.rectToC3(r), space.pointFromC3({ x: 1, y: 2 }), space.pointToC3({ x: 1, y: 2 })],
    [r, r, { x: 1, y: 2 }, { x: 1, y: 2 }], 'C3 on macOS is the placement space');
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
  const s = placer([], { space });
  try {
    s.link.hello();
    s.windowFrame({ x: 0, y: 0, w: 1920, h: 1035 }, 7);
    s.p.resetPosition();
    assert.deepEqual(s.link.take(), [{ v: 1, type: 'set_placement', x: 1720, y: 1035 }]);
  } finally {
    s.done();
  }
});

/** The two displays of the Windows tests in C3 (physical pixels, y down), with the helper's `stable_key` of each, if any. */
const PRIMARY_C3 = { x: 0, y: 0, width: 1920, height: 1080 }, SECOND_C3 = { x: 1920, y: 0, width: 2560, height: 1440 };
const MONITOR_A = '\\\\?\\DISPLAY#DEL41B8#5&2a5d4b8&0&UID4352#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}';
const MONITOR_B = '\\\\?\\DISPLAY#GSM5B7F#5&2a5d4b8&0&UID4357#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}';
const screensList = (keys: (string | undefined)[]) => (): Promise<FakeAnswer> => Promise.resolve({ ok: true, result: { screens:
  [PRIMARY_C3, SECOND_C3].map((frame, i) => ({ display_id: 65537 + i, frame, visible: frame, scale: 1, primary: i === 0,
    ...(keys[i] !== undefined && { stable_key: keys[i] }) })) } });

const NOT_SAVED = { read: () => [], write: () => {} };

/** One Windows launch over `dir`: Electron's ids of the two displays this time, and the helper's keys as `request` answers. */
async function windowsBoot(dir: string, ids: [number, number], request: () => Promise<FakeAnswer>) {
  const primary = display(ids[0], { x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 1920, height: 1040 });
  const second = display(ids[1], { x: 1920, y: 0, width: 2560, height: 1440 }, { x: 1920, y: 0, width: 2560, height: 1400 });
  const logs: string[] = [], keys = new DisplayKeys(request, (line) => logs.push(line), NOT_SAVED);
  await keys.read();
  const space = placementSpace({ getAllDisplays: () => [primary, second], getPrimaryDisplay: () => primary, dipToScreenRect: (_w, r) => r },
    'windows', keys);
  const link = new FakeLink();
  const p = new AvatarPlacer({ link, supportDir: dir, space, stayInPlace: () => false, keyIdle: () => 60, mainWindow: () => null, log: () => {},
    unitAt: () => 1 });
  p.start();
  /** On the second display: her anchor at (2500, 1400). */
  const play = () => {
    link.hello();
    link.message({ type: 'window_frame', frame: { x: 1920, y: 0, w: 2560, h: 1400 }, scale: 1, window_number: 7, display_id: 2 });
    link.message({ type: 'placement', x: 2500, y: 1400, scale: 1.25, display_id: 2, reason: 'drag' });
  };
  return { p, link, logs, play };
}

test('Windows: across a restart, when Electron numbers the same displays anew, her place and last display come back', async () => {
  const t = tempDir();
  const boots: AvatarPlacer[] = [];
  try {
    const first = await windowsBoot(t.dir, [2779098405, 3546017221], screensList([MONITOR_A, MONITOR_B]));
    boots.push(first.p);
    first.play();
    assert.deepEqual(new PlacementFiles(t.dir).placements, { aster: { [MONITOR_B]: { x: 2500, y: -1400, scale: 1.25 } } });
    assert.deepEqual(readState(t.dir), { last_display: { aster: MONITOR_B }, fullscreen_scale: { aster: 1.25 } });

    const second = await windowsBoot(t.dir, [1182370851, 4019843157], screensList([MONITOR_A, MONITOR_B]));
    boots.push(second.p);
    assert.equal(second.p.launchPlacement('aster'), '2500.0,1400.0,1.250', 'her place on the second display');
  } finally {
    for (const p of boots) p.stop();
    t.done();
  }
});

test('Windows: without the helper\'s key of a display nothing is recorded or restored there; her size still is', async () => {
  const t = tempDir();
  const boots: AvatarPlacer[] = [];
  try {
    const silent = await windowsBoot(t.dir, [2779098405, 3546017221], () => Promise.resolve({ ok: false, error: { code: 'helper_exited', message: '' } }));
    boots.push(silent.p);
    silent.play();
    assert.deepEqual(silent.logs, ['PLACEMENT screens.list failed code=helper_exited: the display keys stay as they were']);
    assert.ok(!existsSync(join(t.dir, 'placements.json')));
    assert.deepEqual(readState(t.dir), { fullscreen_scale: { aster: 1.25 } });
    assert.equal(silent.p.currentScreen(), '3546017221', 'her screen this launch is still known');

    const keyless = await windowsBoot(t.dir, [2779098405, 3546017221], screensList([MONITOR_A, undefined]));
    boots.push(keyless.p);
    keyless.play();
    assert.deepEqual(keyless.logs, ['PLACEMENT 1 of 2 displays have no stable key']);
    assert.ok(!existsSync(join(t.dir, 'placements.json')));
    assert.deepEqual(readState(t.dir), { fullscreen_scale: { aster: 1.25 } });

    // Saved on the second display under its key; read on a launch that has no key for it: the main display's default anchor.
    const keyed = await windowsBoot(t.dir, [2779098405, 3546017221], screensList([MONITOR_A, MONITOR_B]));
    boots.push(keyed.p);
    keyed.play();
    const unread = await windowsBoot(t.dir, [1182370851, 4019843157], screensList([MONITOR_A, undefined]));
    boots.push(unread.p);
    assert.equal(unread.p.launchPlacement('aster'), '1720.0,1040.0,1.250');
  } finally {
    for (const p of boots) p.stop();
    t.done();
  }
});

test('display keys that come after the 3 s wait place her once, at her next hello, where they name her place', async () => {
  const primary = display(2779098405, { x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 1920, height: 1040 });
  const second = display(3546017221, { x: 1920, y: 0, width: 2560, height: 1440 }, { x: 1920, y: 0, width: 2560, height: 1400 });
  let answer: () => void = () => {};
  const list = screensList([MONITOR_A, MONITOR_B]), logs: string[] = [];
  const keys = new DisplayKeys(() => new Promise((resolve) => { answer = () => void list().then(resolve); }), (l) => logs.push(l), NOT_SAVED);
  const space = placementSpace({ getAllDisplays: () => [primary, second], getPrimaryDisplay: () => primary, dipToScreenRect: (_w, r) => r },
    'windows', keys);
  const s = placer([], { space, seed: (dir) => {
    writeFileSync(join(dir, 'placements.json'), JSON.stringify({ aster: { [MONITOR_B]: { x: 2500, y: -1400, scale: 1.25 } } }));
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ last_display: { aster: MONITOR_B }, fullscreen_scale: { aster: 1.25 } }));
  } });
  try {
    const read = keys.read();
    assert.equal(await keys.ready(10, [], () => s.p.placeAgain()), false);
    assert.notEqual(s.p.launchPlacement('aster'), '2500.0,1400.0,1.250', 'without the keys the launch takes the main screen');
    answer();
    await read;
    assert.deepEqual(logs, ['PLACEMENT display keys arrived late; placed again']);
    assert.deepEqual(s.link.take(), [], 'no renderer yet');
    s.link.hello();
    assert.deepEqual(s.link.take(), [{ v: 1, type: 'set_placement', x: 2500, y: 1400, scale: 1.25 }]);
    const again = keys.read();
    answer();
    await again;
    s.link.hello();
    assert.deepEqual(s.link.take(), [], 'once');
    assert.equal(logs.length, 1);
  } finally {
    s.done();
  }
});

test('displays that stand as they were saved have their keys before the helper answers; an answer that names them otherwise places her again', async () => {
  const frame = (r: { x: number; y: number; width: number; height: number }) => ({ x: r.x, y: r.y, w: r.width, h: r.height });
  const saved = [{ frame: frame(PRIMARY_C3), key: MONITOR_A }, { frame: frame(SECOND_C3), key: MONITOR_B }], now = saved.map((k) => k.frame);
  const boot = (answer: (string | undefined)[]) => {
    const written: unknown[] = [];
    let late = 0;
    const keys = new DisplayKeys(screensList(answer), () => {}, { read: () => saved, write: (k) => written.push(k) });
    return { keys, written, late: () => late, ready: (frames: Rect[]) => keys.ready(10, frames, () => { late += 1; }) };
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
