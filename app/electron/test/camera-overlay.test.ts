// The 调整全身 / 调整半身 window (src/main/camera/overlay.ts) over a fake BrowserWindow, a fake camera and fake presses, with her size and
// her standing line kept by the real placer over a renderer that takes one placement a frame.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { CameraOverlayWindow, type CameraTarget, type StandingTarget } from '../src/main/camera/overlay.ts';
import type { AvatarCamera } from '../src/main/camera/gesture.ts';
import { shellCamera } from '../src/main/camera/shell.ts';
import { saveSettings } from '../src/main/ops/settings.ts';
import { readState, saveGround } from '../src/main/placement/store.ts';
import { fakeWindow } from './fake-window.ts';
import { macFrames } from './mac-frames.ts';
import { settle } from './wait.ts';

const SCREENS: ScreenInfo[] = [{ id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } },
  { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1050 } }];

/** Her with her foot at (200, 100) DIP on the main screen of a display with `k` units a DIP, 40 points up. */
const standingAt = (k: number, placed: string[] = []): StandingTarget => ({
  resizeStart: () => ({ frame: { x: 100 * k, y: 100 * k, w: 200 * k, h: 300 * k }, scale: 1, visible: { x: 0, y: 0, w: 1440 * k, h: 875 * k }, screen: { x: 0, y: 0, w: 1440 * k, h: 900 * k }, ground: 40, height: 875 }),
  resizePreview: (scale, ground) => { placed.push(`${scale} ${ground}`); },
  resizeCommit: (scale, ground) => { placed.push(`commit ${scale} ${ground}`); },
  followResize: () => {},
});

function overlayWith(target?: CameraTarget, o: { toDip?: (r: { x: number; y: number; w: number; h: number }) => { x: number; y: number; width: number; height: number } } = {}) {
  const { win, emit } = fakeWindow(41);
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let press = (_at: { x: number; y: number }) => {};
  const overlay = new CameraOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/camera',
    makeWindow: () => win,
    // Main screen 900 high, y down.
    toDip: o.toDip ?? ((r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h })),
    fromC3: (b) => b, screens: () => SCREENS, cursor: () => ({ x: 0, y: 0 }),
    presses: (l) => { press = l; return () => {}; },
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    camera: target ?? {
      live: () => {},
      cancelled: () => {},
      commit: () => {},
    },
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  const commit = () => handle('stack', { mainFrame: true, origin: ORIGIN }, { op: 'camera.act', args: ['commit'] }, ops, page);
  return { overlay, emit, call, commit, pushed, press: (at: { x: number; y: number }) => press(at) };
}

const HER = { x: 700, scale: 0.87 }, SAVED = { framing: 'full', render_camera_yaw: 6, render_camera_pitch: -2, render_camera_zoom: 1.5 };

/** `before`: what the user did to her before the panel opens. */
function cameraRig(t: TestContext, saved: Record<string, string | number> = { framing: 'bust', bust_camera_fov: 40, bust_camera_yaw: 6 }, before = (_camera: AvatarCamera, _frame: () => void) => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'camera-framing-'));
  const configPath = join(dir, 'config.json'), changed: string[] = [];
  const disk = { full: false }, renders: Record<string, unknown>[] = [];
  const mac = macFrames(dir, SCREENS[0]!, HER);
  let o!: ReturnType<typeof overlayWith>;
  const shell = shellCamera({
    link: { connected: true, lastPipeline: null, get currentCharacter() { return mac.link.currentCharacter; },
      danceLook: {}, sendCameraLive: () => true, sendSetRender: (p) => { renders.push(p.camera as Record<string, unknown>); return true; },
      sendCloseup: () => true, sendSetPose: () => true, hidden: false, hiddenLayers: [], speaking: false, on: mac.link.on },
    configPath, save: (v) => {
      if (disk.full) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      saveSettings(configPath, v);
    },
    settingsChanged: (keys) => changed.push(...keys), restartAvatar: () => {},
    figure: () => ({ x: 600, y: 0, w: 200, h: 400 }), standing: () => mac.placer, log: () => {}, notice: () => {},
    overlay: (camera) => (o = overlayWith(camera)).overlay,
  });
  t.after(() => { o.overlay.stop(); shell.stop(); mac.placer.stop(); rmSync(dir, { recursive: true, force: true }); });
  saveSettings(configPath, saved);
  before(shell.camera, mac.frame);
  shell.camera.begin();
  return { ...o, disk, dir, configPath, changed, renders, her: mac.her, frame: mac.frame, switchTo: mac.switchTo, camera: shell.camera };
}

test('during a dance 调整全身 says how to move its camera, and leaves hers', () => {
  const told: unknown[] = [], opened: unknown[] = [];
  const shell = shellCamera({
    link: { connected: true, currentCharacter: 'aster', lastPipeline: { render: { camera: { stage: true } } } as never,
      danceLook: {}, sendCameraLive: () => true, sendSetRender: () => true, sendCloseup: () => true, sendSetPose: () => true, hidden: false, hiddenLayers: [], speaking: false, on: () => () => {} },
    configPath: '/nonexistent', save: () => {}, restartAvatar: () => {}, figure: () => ({ x: 100, y: 100, w: 200, h: 400 }), standing: () => { throw new Error('no size or height gesture here'); }, log: () => {},
    notice: (text, receipt) => told.push([/⌘.*⇧|Alt.*Shift/.test(text), receipt]), overlay: () => ({ open: false, begin: (...a) => (opened.push(a), true), leave: () => {} }),
  });
  assert.equal(shell.camera.begin(), true);
  shell.stop();
  assert.deepEqual(told, [[true, true]], 'beside her: no system notification');
  assert.deepEqual(opened, []);
});

test('AvatarCamera.begin returns false when disconnected, without a figure, or when the overlay cannot open', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'camera-begin-')), configPath = join(dir, 'config.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  saveSettings(configPath, { framing: 'full' });
  const state = { connected: false, figure: { x: 100, y: 100, w: 200, h: 400 } as { x: number; y: number; w: number; h: number } | null };
  let o!: ReturnType<typeof overlayWith>;
  const shell = shellCamera({
    link: { get connected() { return state.connected; }, currentCharacter: 'aster', lastPipeline: null,
      danceLook: {}, sendCameraLive: () => true, sendSetRender: () => true, sendCloseup: () => true, sendSetPose: () => true, hidden: false, hiddenLayers: [], speaking: false, on: () => () => {} },
    configPath, save: () => {}, restartAvatar: () => {}, figure: () => state.figure,
    standing: () => ({ resizeStart: () => null, resizePreview: () => {}, resizeCommit: () => {}, followResize: () => {} }),
    log: () => {}, notice: () => {}, overlay: (camera) => (o = overlayWith(camera)).overlay,
  });
  t.after(() => { o.overlay.stop(); shell.stop(); });
  assert.equal(shell.camera.begin(), false, 'disconnected');
  state.connected = true;
  state.figure = null;
  assert.equal(shell.camera.begin(), false, 'no figure');
  state.figure = { x: 100, y: 100, w: 200, h: 400 };
  assert.equal(shell.camera.begin(), false, 'overlay could not open without standing state');
});

test('after a failed save, 完成 retries the edited 半身 fields and keeps concurrent camera changes in both framings', async (t) => {
  const o = cameraRig(t);
  o.call('camera.set', { fov: 50, yaw: 10 });
  o.disk.full = true;
  assert.deepEqual(await o.commit(), { ok: false, error: { code: 'disk_full', detail: 'config.json' } });
  assert.ok(o.overlay.open);
  assert.equal(o.changed.length, 0);
  assert.equal(o.renders.length, 0);
  o.disk.full = false;
  saveSettings(o.configPath, { framing: 'full', render_camera_yaw: 15, bust_camera_distance: 2, bust_camera_yaw: 23 });
  o.call('camera.set', { yaw: 6 });
  assert.ok((await o.commit()).ok);
  assert.equal(o.overlay.open, false);
  assert.deepEqual(o.changed, ['bust_camera_fov', 'bust_camera_yaw']);
  const saved = JSON.parse(readFileSync(o.configPath, 'utf8'));
  assert.deepEqual([saved.bust_camera_fov, saved.bust_camera_yaw, saved.bust_camera_distance], [50, 6, 2]);
  assert.equal(o.renders.at(-1)?.framing, 'full');
  assert.equal(o.renders.at(-1)?.yaw, 15);
});

test('取消 after an unreadable config restores the last known camera without overwriting the file', async (t) => {
  const o = cameraRig(t);
  o.call('camera.set', { yaw: 10 });
  writeFileSync(o.configPath, '{');
  assert.deepEqual(await o.commit(), { ok: false, error: { code: 'config_unreadable', detail: 'config.json' } });
  o.call('camera.act', 'cancel');
  assert.equal(readFileSync(o.configPath, 'utf8'), '{');
  assert.equal(o.renders.at(-1)?.framing, 'bust');
  assert.equal(o.renders.at(-1)?.yaw, 6);
});

test('on a HiDPI display (200% Windows placement units), begin and pressed scale coordinates to CSS px', () => {
  const o = overlayWith(undefined, { toDip: (r) => ({ x: r.x / 2, y: (1800 - (r.y + r.h)) / 2, width: r.w / 2, height: r.h / 2 }) });
  try {
    o.overlay.begin({ x: 200, y: 100, w: 400, h: 800 }, { yaw: 0, pitch: 0 }, null, 'bust', standingAt(2));
    o.call('camera.onState', 1);
    const push = o.pushed.at(-1) as { area: { x: number; y: number; width: number; height: number } };
    assert.deepEqual(push.area, { x: 76, y: -36.5, width: 248, height: 448 });
    o.call('window.setInteractiveRegions', [{ x: 50, y: 50, width: 100, height: 100 }]);
    o.press({ x: 200, y: 725 });
    assert.equal(o.overlay.open, true, 'inside CSS px region does not cancel');
    o.press({ x: 600, y: 725 });
    assert.equal(o.overlay.open, false, 'outside CSS px region cancels');
  } finally {
    o.overlay.stop();
  }
});

/** Where the renderer has her: her size and line, and the last camera it was sent. */
const seen = (o: ReturnType<typeof cameraRig>) => {
  const { yaw, pitch, zoom } = o.renders.at(-1) ?? {};
  return { ...o.her, camera: [yaw, pitch, zoom] };
};

type Edit = 'size' | 'height' | 'camera' | 'reset';
const EDITS: Record<Edit, [op: string, arg: unknown]> = {
  size: ['camera.stand', { scale: 1.25 }],
  height: ['camera.stand', { ground: 250 }],
  camera: ['camera.set', { yaw: 90, pitch: 10, zoom: 3 }],
  reset: ['camera.act', 'reset'],
};

for (const edits of [['size', 'height'], ['height', 'size'], ['size', 'height', 'camera'], ['size', 'camera', 'height', 'reset'], ['size'], ['height'], ['camera']] as Edit[][]) {
  test(`调整全身: 取消 after ${edits.join(', ')} puts all of it back and saves nothing`, (t) => {
    const o = cameraRig(t, SAVED), config = readFileSync(o.configPath, 'utf8');
    for (const edit of edits) {
      o.call(...EDITS[edit]);
      o.frame();
    }
    if (edits.includes('size')) assert.equal(o.her.scale, 1.25, 'the preview is live');
    if (edits.includes('height')) assert.equal(o.her.ground, 250, 'the preview is live');
    o.call('camera.act', 'cancel');
    o.frame();
    assert.equal(o.overlay.open, false);
    const { camera, ...her } = seen(o);
    assert.deepEqual(her, { scale: HER.scale, ground: 0 });
    if (edits.includes('camera')) assert.deepEqual(camera, [6, -2, 1.5]);
    else assert.equal(o.renders.length, 0, 'a camera nobody moved is not sent');
    assert.equal(readFileSync(o.configPath, 'utf8'), config);
    assert.equal(readState(o.dir).ground, undefined);
  });
}

test('调整全身: a press outside undoes size, height and camera as 取消 does', (t) => {
  const o = cameraRig(t, SAVED);
  o.call('window.setInteractiveRegions', [{ x: 1000, y: 100, width: 260, height: 300 }]);
  for (const edit of ['size', 'height', 'camera'] as const) o.call(...EDITS[edit]);
  o.frame();
  o.press({ x: 100, y: 100 });
  o.frame();
  assert.deepEqual(seen(o), { scale: HER.scale, ground: 0, camera: [6, -2, 1.5] });
});

test('调整全身: the window closed by the system undoes what was not saved', (t) => {
  const o = cameraRig(t, SAVED);
  for (const edit of ['size', 'height', 'camera'] as const) o.call(...EDITS[edit]);
  o.frame();
  o.emit('win:closed');
  o.frame();
  assert.deepEqual([seen(o), o.overlay.open], [{ scale: HER.scale, ground: 0, camera: [6, -2, 1.5] }, false]);
});

test('调整全身: 恢复默认 puts size and height back and leaves the camera; 复位 the other way round', (t) => {
  const o = cameraRig(t, SAVED);
  const value = () => (o.pushed.at(-1) as { value: { zoom: number }; standing: { scale: number; ground: number } });
  o.call('camera.onState', 1);
  for (const edit of ['size', 'height', 'camera'] as const) o.call(...EDITS[edit]);
  o.frame();
  o.call('camera.act', 'resetStanding');
  o.frame();
  assert.deepEqual([o.her, value().value.zoom], [{ scale: 1, ground: 0 }, 3]);
  o.call(...EDITS.size);
  o.frame();
  o.call('camera.act', 'reset');
  o.frame();
  assert.deepEqual([o.her.scale, value().value.zoom], [1.25, 1]);
});

test('调整全身: a 完成 whose camera is not written saves no size or height either, and 取消 still undoes all', async (t) => {
  const o = cameraRig(t, SAVED);
  for (const edit of ['size', 'height', 'camera'] as const) o.call(...EDITS[edit]);
  o.frame();
  o.disk.full = true;
  assert.equal((await o.commit()).ok, false);
  assert.deepEqual([o.overlay.open, readState(o.dir).ground], [true, undefined]);
  o.call('camera.act', 'cancel');
  o.frame();
  assert.deepEqual(seen(o), { scale: HER.scale, ground: 0, camera: [6, -2, 1.5] });
});

test('调整全身: a window that closes by itself undoes all', async (t) => {
  const o = cameraRig(t, SAVED);
  for (const edit of ['size', 'height', 'camera'] as const) o.call(...EDITS[edit]);
  o.frame();
  o.emit('win:closed');
  o.frame();
  assert.equal(o.overlay.open, false);
  assert.deepEqual(seen(o), { scale: HER.scale, ground: 0, camera: [6, -2, 1.5] });
});

test('调整全身: another character ends it, with her own line and the size from before', async (t) => {
  const o = cameraRig(t, SAVED);
  saveGround(o.dir, 'birch', 30);
  for (const edit of ['size', 'height', 'camera'] as const) o.call(...EDITS[edit]);
  o.frame();
  o.switchTo('birch');
  await settle();
  o.frame();
  assert.equal(o.overlay.open, false);
  assert.deepEqual(seen(o), { scale: HER.scale, ground: 30, camera: [6, -2, 1.5] });
  assert.deepEqual(readState(o.dir).ground, { birch: 30 });
});

test('a gesture the panel interrupts puts her size and height back, and the panel begins there', async (t) => {
  const o = cameraRig(t, SAVED, (camera, frame) => {
    camera.gesture({ phase: 'began', dx: 0, dy: 0, zoom: 1, size: 1, rise: 0 });
    camera.gesture({ phase: 'changed', dx: 0, dy: 0, zoom: 1, size: 1.5, rise: 90 });
    frame();
  });
  o.frame();
  assert.deepEqual([o.her.scale, o.her.ground], [HER.scale, 0]);
  o.call('camera.onState', 1);
  assert.equal((o.pushed.at(-1) as { standing: { scale: number } }).standing.scale, HER.scale);
});

test('a gesture another character interrupts leaves her neither its size nor its height', async (t) => {
  const o = cameraRig(t, SAVED);
  o.call('camera.act', 'cancel');
  o.camera.gesture({ phase: 'began', dx: 0, dy: 0, zoom: 1, size: 1, rise: 0 });
  o.camera.gesture({ phase: 'changed', dx: 0, dy: 0, zoom: 1, size: 1.5, rise: 90 });
  o.frame();
  o.switchTo('birch');
  await settle();
  o.frame();
  assert.deepEqual([o.her.scale, o.her.ground], [HER.scale, 0]);
});

test('调整全身: 完成 keeps every change', async (t) => {
  const o = cameraRig(t, SAVED);
  for (const edit of ['size', 'height', 'camera'] as const) o.call(...EDITS[edit]);
  assert.ok((await o.commit()).ok);
  o.frame();
  assert.deepEqual(seen(o), { scale: 1.25, ground: 250, camera: [90, 10, 3] });
  assert.deepEqual([readState(o.dir).ground, JSON.parse(readFileSync(o.configPath, 'utf8')).render_camera_zoom], [{ aster: 250 }, 3]);
});

test('on a 200% Windows display her line stays in points, and the area over her grows from her foot', () => {
  const o = overlayWith(undefined, { toDip: (r) => ({ x: r.x / 2, y: (1800 - (r.y + r.h)) / 2, width: r.w / 2, height: r.h / 2 }) }), placed: string[] = [];
  try {
    o.overlay.begin({ x: 200, y: 200, w: 400, h: 600 }, { yaw: 0, pitch: 0, zoom: 1 }, null, 'full', standingAt(2, placed));
    o.call('camera.onState', 1);
    o.call('camera.stand', { scale: 1.5 });
    const { area, standing } = o.pushed.at(-1) as { area: object; standing: object };
    assert.deepEqual(area, { x: 26, y: 301, width: 348, height: 498 });
    assert.deepEqual(standing, { scale: 1.5, ground: 40, minGround: -875 / 3, maxPercent: 200 });
    o.call('camera.stand', { ground: 5000 });
    assert.deepEqual(placed, ['1.5 40', `1.5 ${875 / 3}`], 'a third of the visible frame at most');
  } finally {
    o.overlay.stop();
  }
});
