// 拍照's window (src/main/camera/photo-overlay.ts): the page's `photo.*` ops, what its last capture is given to, and what
// closes it.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { BridgeFailure } from '../src/common/bridge.ts';
import type { AvatarHello, Box } from '../src/common/c3.ts';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { PhotoOverlayWindow, type PhotoTarget } from '../src/main/camera/photo-overlay.ts';
import { CAPTURE_OFFERS, linkAvatarHost } from '../src/main/renderer/avatar-host.ts';
import { HostLink, type LinkEvent } from '../src/main/renderer/link.ts';
import { FakeAvatar } from './fake-avatar.ts';
import { until } from './wait.ts';

const UNIX_LINK = process.platform === 'win32' ? "the fake avatar connects to the link's Unix socket, macOS's C3 transport" : false;

type Handler = (...args: never[]) => void;

/** A BrowserWindow in miniature: what the overlay calls, recorded; `contents` events fire through `emit`. */
function fakeWindow() {
  const calls: string[] = [];
  const handlers = new Map<string, Handler>();
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const win = {
    webContents: { id: 43, isDestroyed: () => false, send: () => {}, on: (name: string, fn: Handler) => handlers.set(name, fn) },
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

const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };
const SIDE: ScreenInfo = { id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1050 } };

/** A renderer as the overlay sees it; the test sets what it lists and what the shutter answers. */
class Target implements PhotoTarget {
  hello: AvatarHello | null = { v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, capabilities: ['ack', 'render_live', 'photo', 'capture'] };
  companionCapabilities = ['render_live', 'photo', 'capture'];
  listeners = new Set<(e: LinkEvent) => void>();
  shot: () => Promise<{ file: string; width: number; height: number }> = async () => ({ file: 'Endfield-si-20261120-101010.png', width: 1080, height: 1920 });
  backgrounds: string[] = [];
  capture?: (background: string) => Promise<{ file: string; width: number; height: number }> = (background) => {
    this.backgrounds.push(background);
    return this.shot();
  };
  on(l: (e: LinkEvent) => void) {
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  }
}

function overlayWith(figure: Box | null = { x: 700, y: 300, w: 180, h: 280 }, link: PhotoTarget = new Target(),
  o: { toDip?: (r: { x: number; y: number; w: number; h: number }) => { x: number; y: number; width: number; height: number } } = {}) {
  const { win, calls, emit } = fakeWindow();
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  let cursor = { x: 0, y: 0 };
  const listeners = new Set<(at: { x: number; y: number }) => void>();
  let made = 0;
  const files = { copied: [] as string[], revealed: [] as string[], readable: true };
  const overlay = new PhotoOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/photo',
    makeWindow: () => {
      made += 1;
      return win;
    },
    // Main screen 900 high, y down.
    toDip: o.toDip ?? ((r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h })),
    fromC3: (b) => b, screens: () => [MAIN, SIDE], cursor: () => cursor,
    presses: (l) => {
      listeners.add(l);
      return () => { listeners.delete(l); };
    },
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map([['window.close', () => null]]),
    figure: () => figure, link,
    copyCapture: async (file) => {
      files.copied.push(file);
      return files.readable;
    },
    revealCapture: (file) => { files.revealed.push(file); },
  });
  const pushed: unknown[] = [];
  const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
  const call = (op: string, ...args: unknown[]) => ops.get(op)!(args, page);
  const press = (at: { x: number; y: number }) => { for (const l of [...listeners]) l(at); };
  return { overlay, calls, emit, call, ops: () => ops, pushed, press, listeners, files, made: () => made,
    setCursor: (p: { x: number; y: number }) => { cursor = p; } };
}

async function failure(p: unknown): Promise<{ code: string; detail: string }> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof BridgeFailure);
    return { code: e.code, detail: e.detail };
  }
  assert.fail('did not throw');
}

test('拷贝 and the file manager take this opening\'s last capture; before one, or once closed, they fail', async () => {
  const link = new Target();
  const o = overlayWith(undefined, link);
  o.overlay.begin();
  assert.deepEqual(await failure((async () => o.call('photo.copy'))()), { code: 'failed', detail: '尚未拍摄照片' });
  assert.deepEqual(await failure((async () => o.call('photo.reveal'))()), { code: 'failed', detail: '尚未拍摄照片' });
  await o.call('photo.capture');
  link.shot = async () => ({ file: 'Endfield-si-20261120-101011.png', width: 1080, height: 1920 });
  await o.call('photo.capture');
  assert.equal(await o.call('photo.copy'), null);
  assert.equal(o.call('photo.reveal'), null);
  assert.deepEqual([o.files.copied, o.files.revealed], [['Endfield-si-20261120-101011.png'], ['Endfield-si-20261120-101011.png']]);
  o.files.readable = false;
  assert.deepEqual(await failure(o.call('photo.copy')), { code: 'failed', detail: '照片读取失败' });
  // A new opening starts without a capture.
  o.call('photo.close');
  assert.deepEqual(await failure((async () => o.call('photo.reveal'))()), { code: 'failed', detail: '拍照已结束' });
  o.overlay.begin();
  assert.deepEqual(await failure((async () => o.call('photo.reveal'))()), { code: 'failed', detail: '尚未拍摄照片' });
  o.overlay.stop();
});

test('Esc, a press outside the bar, a page that is gone or hung and a lost renderer close it', () => {
  const link = new Target();
  const o = overlayWith(undefined, link);
  const bar = { x: 600, y: 600, width: 400, height: 120 };

  o.overlay.begin();
  o.call('window.setInteractiveRegions', [bar]);
  // A press in a region keys the window, as a desktop panel's requestKey does.
  o.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left', x: 610, y: 610 });
  assert.deepEqual(o.calls.slice(-2), ['focusable true', 'focus']);
  // C3 y up: page y 650 is 875 − 650 = 225.
  o.press({ x: 700, y: 225 });
  assert.equal(o.overlay.open, true);
  let prevented = 0;
  o.emit('before-input-event', { preventDefault: () => { prevented += 1; } }, { type: 'keyDown', key: 'Enter' });
  assert.equal(o.overlay.open, true);
  o.emit('before-input-event', { preventDefault: () => { prevented += 1; } }, { type: 'keyDown', key: 'Escape' });
  assert.deepEqual([o.overlay.open, prevented], [false, 1]);
  assert.deepEqual(o.calls.slice(-2), ['focusable false', 'destroy']);

  o.overlay.begin();
  o.call('window.setInteractiveRegions', [bar]);
  o.press({ x: 100, y: 600 });
  assert.equal(o.overlay.open, false);

  for (const event of ['render-process-gone', 'unresponsive']) {
    o.overlay.begin();
    o.emit(event);
    assert.equal(o.overlay.open, false, event);
  }

  o.overlay.begin();
  for (const l of [...link.listeners]) l({ kind: 'lost', reason: 'eof' });
  assert.deepEqual([o.overlay.open, link.listeners.size], [false, 0]);
  assert.equal(o.call('photo.close'), null, 'closing twice is fine');
});

test('over C3: photo.capture sends `capture` and answers her `captured`; the overlay sends no photo state', { skip: UNIX_LINK }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'photo-l-'));
  const link = new HostLink({ path: join(dir, 'run/avatar.sock'), transport: 'unix', pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, cursor: () => ({ x: 1150, y: 1200 }), offers: CAPTURE_OFFERS });
  await link.start();
  const saved: string[] = [];
  const captureDir = join(dir, 'Pictures', 'Agentic Complex');
  const o = overlayWith(undefined, linkAvatarHost(link, () => true, { captureDir, captureSaved: (file) => saved.push(file) }));
  try {
    const a = new FakeAvatar(link);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['ack', 'render_live', 'photo', 'capture'] });
    assert.ok(await until(2, () => link.hello?.pid === 99));

    assert.equal(o.overlay.begin(), true);
    const shot = o.call('photo.capture') as Promise<unknown>;
    assert.ok(await until(1, () => a.last('capture') !== undefined));
    const req = a.last('capture')!.req;
    assert.equal(a.last('capture')!.background, 'transparent');
    assert.ok(existsSync(captureDir));
    a.send({ type: 'ack', req, ok: true });
    a.send({ type: 'captured', req, file: 'Endfield-aster-20261120-101010.png', width: 1080, height: 1920 });
    assert.deepEqual(await shot, { file: 'Endfield-aster-20261120-101010.png' });
    assert.deepEqual(saved, ['Endfield-aster-20261120-101010.png']);

    o.call('photo.close');
    assert.equal(a.last('set_render'), undefined);
    a.socket.destroy();
  } finally {
    o.overlay.stop();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
