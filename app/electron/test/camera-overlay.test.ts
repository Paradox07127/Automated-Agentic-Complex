// 调整镜头's camera mode and its window (src/main/camera/overlay.ts) over a fake BrowserWindow, a fake camera and fake presses.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { CameraOverlayWindow, type CameraTarget } from '../src/main/camera/overlay.ts';
import { shellCamera } from '../src/main/camera/shell.ts';

/** 半身's box as its rows default. */
const BOX = { head: 0.62, size: 1, rise: 0, cover: false };

const K = 0.4;

const SCREENS: ScreenInfo[] = [{ id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } },
  { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1050 } }];

type Handler = (...args: never[]) => void;

/** A BrowserWindow in miniature: what the overlay calls, recorded; `contents` events fire through `emit`. */
function fakeWindow() {
  const calls: string[] = [];
  const handlers = new Map<string, Handler>();
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const win = {
    webContents: { id: 41, isDestroyed: () => false, send: () => {}, on: (name: string, fn: Handler) => handlers.set(name, fn) },
    on: (name: string, fn: Handler) => handlers.set(`win:${name}`, fn),
    isDestroyed: () => false,
    loadURL: async (url: string) => { calls.push(`load ${url}`); },
    showInactive: () => calls.push('showInactive'),
    hide: () => calls.push('hide'),
    focus: () => calls.push('focus'),
    setFocusable: (on: boolean) => calls.push(`focusable ${on}`),
    setIgnoreMouseEvents: (on: boolean) => calls.push(`ignore ${on}`),
    getBounds: () => bounds,
    setBounds: (b: typeof bounds) => {
      bounds = b;
      calls.push(`bounds ${b.x},${b.y} ${b.width}x${b.height}`);
    },
    destroy: () => calls.push('destroy'),
  };
  const emit = (name: string, ...args: unknown[]) => (handlers.get(name) as ((...a: unknown[]) => void) | undefined)?.(...args);
  return { win: win as unknown as BrowserWindow, calls, emit };
}

function overlayWith(target?: CameraTarget, o: { toDip?: (r: { x: number; y: number; w: number; h: number }) => { x: number; y: number; width: number; height: number } } = {}) {
  const { win, calls, emit } = fakeWindow();
  const camera: string[] = [];
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let cursor = { x: 0, y: 0 };
  const listeners = new Set<(at: { x: number; y: number }) => void>();
  let made = 0;
  const overlay = new CameraOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/camera',
    makeWindow: () => {
      made += 1;
      return win;
    },
    // Main screen 900 high, y down.
    toDip: o.toDip ?? ((r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h })),
    fromC3: (b) => b, screens: () => SCREENS, cursor: () => cursor,
    presses: (l) => {
      listeners.add(l);
      return () => { listeners.delete(l); };
    },
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    camera: target ?? {
      live: (v) => camera.push(`live ${Object.values(v).join(',')}`),
      cancelled: () => camera.push('cancelled'),
      commit: (v) => camera.push(`commit ${Object.values(v).join(',')}`),
    },
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  const press = (at: { x: number; y: number }) => { for (const l of [...listeners]) l(at); };
  return { overlay, calls, emit, camera, call, pushed, press, listeners, made: () => made,
    setCursor: (p: { x: number; y: number }) => { cursor = p; } };
}

test('begin covers her screen\'s visible frame without taking the front app, pushes the area and value, and the page drags her', () => {
  const o = overlayWith();
  assert.equal(o.overlay.open, false);
  o.overlay.begin({ x: 1600, y: 100, w: 200, h: 400 }, { yaw: 10, pitch: 0, zoom: 1 }, 2, 'full');
  assert.equal(o.overlay.open, true);
  assert.deepEqual(o.calls, ['focusable false', 'load agentic-complex-ui://app/stack.html#/camera', 'bounds 1440,-150 1920x1050', 'showInactive']);
  o.call('camera.onState', 1);
  assert.deepEqual(o.pushed, [{ area: { x: 136, y: 526, width: 248, height: 448 }, value: { yaw: 10, pitch: 0, zoom: 1 }, editing: true,
    closeup: true, framing: 'full' }]);
  // Page drags are y down: 10 right and 5 down turn her right and tilt the camera down.
  o.call('camera.drag', 10, 5);
  o.call('camera.endDrag');
  o.call('camera.scroll', 0);
  o.call('camera.act', 'fullBody');
  assert.deepEqual(o.camera, [`live ${10 + 10 * K},${-5 * K},1`]);
  assert.throws(() => o.call('camera.act', 'zoom'), /invalid_args/);
  assert.throws(() => o.call('camera.drag', 'x', 1), /invalid_args/);
  o.call('camera.act', 'closeup');
  o.call('camera.act', 'commit');
  assert.deepEqual(o.camera.slice(1), [`live ${10 + 10 * K},${-5 * K},2`, 'commit 14,-2,2']);
  assert.equal(o.overlay.open, false);
  assert.equal(o.calls.at(-1), 'destroy');
  assert.equal(o.listeners.size, 0);
  // The next 调整镜头 creates a fresh window since end() destroyed the transient overlay.
  o.overlay.begin({ x: 100, y: 100, w: 200, h: 400 }, { yaw: 0, pitch: 0, zoom: 1 }, null, 'full');
  assert.equal(o.made(), 2);
  assert.deepEqual(o.pushed.at(-1), { area: { x: 76, y: 351, width: 248, height: 448 }, value: { yaw: 0, pitch: 0, zoom: 1 }, editing: true,
    closeup: false, framing: 'full' });
  o.overlay.stop();
  assert.equal(o.overlay.open, false);
});

test('半身 视场角 through shellCamera: a set_render with the clamped fov live, saved as bust_camera_fov on 完成; none in 全身', () => {
  const dir = mkdtempSync(join(tmpdir(), 'camera-fov-'));
  try {
    const configPath = join(dir, 'config.json');
    const sent: unknown[] = [], saved: Record<string, string | number | boolean>[] = [];
    let o!: ReturnType<typeof overlayWith>;
    const shell = shellCamera({
      link: { connected: true, capabilities: ['camera_free', 'camera_lens'], lastPipeline: null,
        sendCameraLive: (yaw, pitch, zoom, lens) => { sent.push({ yaw, pitch, zoom, ...lens }); return true; },
        sendSetRender: (payload) => { sent.push(payload.camera); return true; },
        sendCloseup: () => true, sendSetPose: () => true, on: () => () => {} },
      configPath, avatarPid: () => null, save: (v) => { saved.push(v); }, restartAvatar: () => {},
      figure: () => ({ x: 100, y: 100, w: 200, h: 400 }), log: () => {},
      overlay: (camera) => (o = overlayWith(camera)).overlay,
    });
    writeFileSync(configPath, JSON.stringify({ framing: 'bust', bust_camera_yaw: 0, bust_camera_pitch: 0, bust_camera_distance: 1.5, bust_camera_fov: 40, bust_head: 0.62, bust_size: 1, bust_rise: 0, bust_cover_taskbar: false }));
    assert.equal(shell.camera.begin(), true);
    o.call('camera.set', { fov: 75 });
    assert.deepEqual(sent, [{ yaw: 0, pitch: 0, zoom: undefined, distance: 1.5, fov: 60, ...BOX }]);
    o.call('camera.act', 'commit');
    assert.deepEqual(saved, [{ bust_camera_fov: 60 }]);
    assert.equal((sent.at(-1) as { fov: number }).fov, 60);
    writeFileSync(configPath, JSON.stringify({ framing: 'full' }));
    sent.length = 0;
    assert.equal(shell.camera.begin(), true);
    o.call('camera.set', { fov: 30 });
    o.call('camera.act', 'cancel');
    assert.deepEqual(sent, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

test('Esc cancels once the overlay is key and Return is left to the page; a press outside the area and the panel cancels, one inside does not', () => {
  const o = overlayWith();
  o.overlay.begin({ x: 100, y: 100, w: 200, h: 400 }, { yaw: 0, pitch: 0, zoom: 1 }, null, 'full');
  o.call('window.setInteractiveRegions', [{ x: 76, y: 351, width: 248, height: 448 }]);
  // A press in a region keys the window, as a desktop panel's requestKey does.
  o.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left', x: 80, y: 400 });
  assert.deepEqual(o.calls.slice(-2), ['focusable true', 'focus']);
  o.press({ x: 150, y: 300 });
  assert.equal(o.overlay.open, true);
  o.call('camera.drag', 10, 0);
  let prevented = 0;
  o.emit('before-input-event', { preventDefault: () => { prevented += 1; } }, { type: 'keyDown', key: 'a' });
  assert.equal(o.overlay.open, true);
  o.emit('before-input-event', { preventDefault: () => { prevented += 1; } }, { type: 'keyDown', key: 'Escape' });
  assert.deepEqual([o.overlay.open, prevented, o.camera.at(-1)], [false, 1, 'cancelled']);
  o.overlay.begin({ x: 100, y: 100, w: 200, h: 400 }, { yaw: 0, pitch: 0, zoom: 1 }, null, 'full');
  o.emit('before-input-event', { preventDefault: () => { prevented += 1; } }, { type: 'keyDown', key: 'Enter' });
  assert.deepEqual([o.overlay.open, prevented], [true, 1], 'Return reaches the page, whose number boxes take it');
  o.call('camera.act', 'commit');
  assert.deepEqual([o.overlay.open, o.camera.at(-1)], [false, 'commit 0,0,1']);
  o.overlay.begin({ x: 100, y: 100, w: 200, h: 400 }, { yaw: 0, pitch: 0, zoom: 1 }, null, 'full');
  o.call('window.setInteractiveRegions', [{ x: 76, y: 351, width: 248, height: 448 }]);
  o.press({ x: 900, y: 300 });
  assert.equal(o.overlay.open, false);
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
      assert.deepEqual(o.calls.slice(-3), ['focusable false', 'ignore true', 'destroy']);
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
