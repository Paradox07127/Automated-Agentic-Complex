// 调整镜头's camera mode and its window (src/main/camera/overlay.ts) over a fake BrowserWindow, a fake camera and fake presses.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { CameraOverlayWindow, type CameraTarget } from '../src/main/camera/overlay.ts';
import { shellCamera } from '../src/main/camera/shell.ts';
import { fakeWindow } from './fake-window.ts';

const SCREENS: ScreenInfo[] = [{ id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } },
  { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1050 } }];

function overlayWith(target?: CameraTarget, o: { toDip?: (r: { x: number; y: number; w: number; h: number }) => { x: number; y: number; width: number; height: number } } = {}) {
  const { win, calls, emit } = fakeWindow(41);
  const camera: string[] = [];
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let cursor = { x: 0, y: 0 };
  let press = (_at: { x: number; y: number }) => {};
  const overlay = new CameraOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/camera',
    makeWindow: () => win,
    // Main screen 900 high, y down.
    toDip: o.toDip ?? ((r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h })),
    fromC3: (b) => b, screens: () => SCREENS, cursor: () => cursor,
    presses: (l) => { press = l; return () => {}; },
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    camera: target ?? {
      live: () => {},
      cancelled: () => camera.push('cancelled'),
      commit: () => {},
    },
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  return { overlay, calls, emit, camera, call, pushed, press: (at: { x: number; y: number }) => press(at),
    setCursor: (p: { x: number; y: number }) => { cursor = p; } };
}

test('调整镜头 begun in 半身 saves the bust camera on 完成 though the framing turned 全身 meanwhile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'camera-framing-'));
  try {
    const configPath = join(dir, 'config.json');
    const saved: Record<string, string | number | boolean>[] = [];
    let o!: ReturnType<typeof overlayWith>;
    const shell = shellCamera({
      link: { connected: true, capabilities: ['camera_free', 'camera_lens'], lastPipeline: null,
        sendCameraLive: () => true, sendSetRender: () => true, sendCloseup: () => true, sendSetPose: () => true, on: () => () => {} },
      configPath, avatarPid: () => null, save: (v) => { saved.push(v); }, restartAvatar: () => {},
      figure: () => ({ x: 100, y: 100, w: 200, h: 400 }), log: () => {},
      overlay: (camera) => (o = overlayWith(camera)).overlay,
    });
    writeFileSync(configPath, JSON.stringify({ framing: 'bust', bust_camera_yaw: 0, bust_camera_pitch: 0, bust_camera_distance: 1.5, bust_camera_fov: 40, bust_head: 0.62, bust_size: 1, bust_rise: 0, bust_cover_taskbar: false }));
    assert.equal(shell.camera.begin(), true);
    o.call('camera.set', { fov: 50 });
    writeFileSync(configPath, JSON.stringify({ framing: 'full' }));
    o.call('camera.act', 'commit');
    assert.deepEqual(saved, [{ bust_camera_yaw: 0, bust_camera_pitch: 0, bust_camera_distance: 1.5, bust_camera_fov: 50, bust_head: 0.62, bust_size: 1, bust_rise: 0, bust_cover_taskbar: false }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const event of ['render-process-gone', 'unresponsive']) {
  test(`a page that is ${event === 'unresponsive' ? 'hung' : 'gone'} mid-drag cancels the edit and lets clicks through again`, () => {
    const o = overlayWith();
    try {
      o.overlay.begin({ x: 100, y: 100, w: 200, h: 400 }, { yaw: 0, pitch: 0, zoom: 1 }, null, 'full');
      o.call('window.setInteractiveRegions', [{ x: 76, y: 351, width: 248, height: 448 }]);
      o.setCursor({ x: 100, y: 400 });
      o.overlay.tick();
      o.call('camera.drag', 10, 0);
      o.emit(event);
      o.setCursor({ x: 1000, y: 400 });
      o.overlay.tick();
      assert.equal(o.calls.filter((c) => c.startsWith('ignore')).at(-1), 'ignore true', 'the window takes the pointer');
      assert.equal(o.overlay.open, false);
      assert.equal(o.calls.at(-1), 'destroy');
      assert.equal(o.camera.at(-1), 'cancelled');
    } finally {
      o.overlay.stop();
    }
  });
}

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

test('Esc cancels, a press outside the area and the panel cancels, one inside does not', () => {
  const o = overlayWith(), begin = () => {
    o.overlay.begin({ x: 100, y: 100, w: 200, h: 400 }, { yaw: 0, pitch: 0, zoom: 1 }, null, 'full');
    o.call('window.setInteractiveRegions', [{ x: 76, y: 351, width: 248, height: 448 }]);
  };
  begin();
  o.press({ x: 150, y: 300 });
  o.emit('before-input-event', { preventDefault: () => {} }, { type: 'keyDown', key: 'Enter' });
  assert.equal(o.overlay.open, true, 'Return is the page\'s, whose number boxes take it');
  o.emit('before-input-event', { preventDefault: () => {} }, { type: 'keyDown', key: 'Escape' });
  assert.equal(o.overlay.open, false);
  begin();
  o.press({ x: 900, y: 300 });
  assert.equal(o.overlay.open, false);
});
