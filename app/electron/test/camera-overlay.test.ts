// 调整镜头's camera mode and its window (src/main/camera/overlay.ts) over a fake BrowserWindow, a fake camera and fake presses.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { CameraOverlayWindow, type CameraTarget } from '../src/main/camera/overlay.ts';
import { shellCamera } from '../src/main/camera/shell.ts';
import { saveSettings } from '../src/main/ops/settings.ts';
import { fakeWindow } from './fake-window.ts';

const SCREENS: ScreenInfo[] = [{ id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } },
  { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1050 } }];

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

function cameraRig(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'camera-framing-'));
  const configPath = join(dir, 'config.json'), changed: string[] = [];
  const disk = { full: false }, renders: Record<string, unknown>[] = [];
  let o!: ReturnType<typeof overlayWith>;
  const shell = shellCamera({
    link: { connected: true, lastPipeline: null,
      sendCameraLive: () => true, sendSetRender: (p) => { renders.push(p.camera as Record<string, unknown>); return true; },
      sendCloseup: () => true, sendSetPose: () => true, hidden: false, hiddenLayers: [], speaking: false, on: () => () => {} },
    configPath, save: (v) => {
      if (disk.full) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      saveSettings(configPath, v);
    },
    settingsChanged: (keys) => changed.push(...keys), restartAvatar: () => {},
    figure: () => ({ x: 100, y: 100, w: 200, h: 400 }), standing: () => { throw new Error('no size or height gesture here'); }, log: () => {}, notice: () => {},
    overlay: (camera) => (o = overlayWith(camera)).overlay,
  });
  t.after(() => { o.overlay.stop(); shell.stop(); rmSync(dir, { recursive: true, force: true }); });
  saveSettings(configPath, { framing: 'bust', bust_camera_fov: 40, bust_camera_yaw: 6 });
  assert.equal(shell.camera.begin(), true);
  return { ...o, disk, configPath, changed, renders };
}

test('during a dance 调整镜头 says how to move its camera, and leaves hers', () => {
  const told: unknown[] = [], opened: unknown[] = [];
  const shell = shellCamera({
    link: { connected: true, lastPipeline: { render: { camera: { stage: true } } } as never,
      sendCameraLive: () => true, sendSetRender: () => true, sendCloseup: () => true, sendSetPose: () => true, hidden: false, hiddenLayers: [], speaking: false, on: () => () => {} },
    configPath: '/nonexistent', save: () => {}, restartAvatar: () => {}, figure: () => ({ x: 100, y: 100, w: 200, h: 400 }), standing: () => { throw new Error('no size or height gesture here'); }, log: () => {},
    notice: (_text, receipt) => told.push(receipt), overlay: () => ({ open: false, begin: (...a) => opened.push(a) }),
  });
  assert.equal(shell.camera.begin(), false);
  shell.stop();
  assert.deepEqual(told, [true], 'beside her: no system notification');
  assert.deepEqual(opened, []);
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
    o.overlay.begin({ x: 200, y: 100, w: 400, h: 800 }, { yaw: 0, pitch: 0, zoom: 1 }, 2, 'full');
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

test('a press outside the area and the panel cancels, one inside does not', () => {
  const o = overlayWith();
  o.overlay.begin({ x: 100, y: 100, w: 200, h: 400 }, { yaw: 0, pitch: 0, zoom: 1 }, null, 'full');
  o.call('window.setInteractiveRegions', [{ x: 76, y: 351, width: 248, height: 448 }]);
  o.press({ x: 150, y: 300 });
  assert.equal(o.overlay.open, true);
  o.press({ x: 900, y: 300 });
  assert.equal(o.overlay.open, false);
});
