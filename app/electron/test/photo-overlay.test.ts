import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import type { BridgeFailure } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { photoFolder, savePhotoFolder } from '../src/main/placement/store.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import type { PhotoOverlayState } from '../../../protocol/ui-bridge/desktop.mts';
import { PhotoOverlayWindow, type PhotoPorts } from '../src/main/camera/photo-overlay.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { fakeWindow } from './fake-window.ts';
import { sleep, until } from './wait.ts';

const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };

function overlayWith(ports: PhotoPorts, calls: string[] = [], presses = (_l: (at: { x: number; y: number }) => void) => {}) {
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const overlay = new PhotoOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/photo', makeWindow: () => fakeWindow(43, calls).win,
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }),
    fromC3: (b) => b, screens: () => [MAIN], cursor: () => ({ x: 0, y: 0 }), presses: (l) => { presses(l); return () => {}; },
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    figure: () => ({ x: 700, y: 300, w: 180, h: 280 }), ...ports, copyCapture: async () => true, revealCapture: () => {},
  });
  return { overlay, call: (op: string, ...args: unknown[]) => ops.get(op)!(args, new PageSession(() => {})) };
}

test('over C3: a picture goes into the chosen folder; her pose and filter last until the page closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'photo-l-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  await link.start();
  link.rendererStarted();
  const saved: string[] = [], poses: (string | null)[] = [], calls: string[] = [];
  const clicks = () => calls.filter((c) => c.startsWith('ignore')).at(-1);
  const captureDir = join(dir, 'Pictures', 'Agentic Complex');
  let chosen = join(dir, 'chosen');
  mkdirSync(chosen);
  let held: string | null = 'sit', posed = Promise.resolve(), worn = 'film';
  const o = overlayWith({
    link, captureDir, captureSaved: (path) => saved.push(path), log: () => {}, filter: () => worn,
    folder: () => photoFolder(dir) ?? captureDir, pickFolder: async () => {
      o.overlay.setClicksAgain();
      assert.equal(clicks(), 'ignore true', 'hidden behind the folder\'s window');
      savePhotoFolder(dir, chosen);
      return true;
    },
    poses: { list: () => [{ id: 'sit', title: '坐' }, { id: 'pose', title: '拍照姿势' }], current: () => held, set: async (id) => {
      poses.push(id);
      await posed;
      held = id;
    } },
  }, calls);
  try {
    const a = new FakeAvatar(link);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['capture'] });
    assert.ok(await until(2, () => link.hello?.pid === 99));

    assert.equal(o.overlay.begin(), true);
    await o.call('photo.pose', 'pose');
    const coloured = o.call('photo.filter', 'cold');
    assert.ok(await until(1, () => a.last('set_render') !== undefined));
    a.send({ type: 'ack', req: a.last('set_render')!.req, ok: true });
    await coloured;
    await o.call('photo.folder');
    assert.equal(clicks(), 'ignore true forward', 'back');
    const file = 'Endfield-aster-20261120-101010.png', second = 'Endfield-aster-20261120-101010-2.png';
    const shoot = async (name: string, meanwhile = async () => {}) => {
      a.got.length = 0;
      const shot = o.call('photo.capture', 150) as Promise<unknown>;
      assert.ok(await until(1, () => a.last('capture') !== undefined));
      const { req, scale } = a.last('capture')!;
      assert.equal(scale, 150);
      await meanwhile();
      writeFileSync(join(captureDir, file), name);
      a.send({ type: 'ack', req, ok: true });
      a.send({ type: 'captured', req, file, width: 1080, height: 1920 });
      return shot;
    };
    // The renderer gives the second picture of the same second the name again: the first has left its folder.
    for (const name of [file, second]) assert.deepEqual(await shoot(name), { file: name, width: 1080, height: 1920 });
    assert.deepEqual(saved, [join(chosen, file), join(chosen, second)]);
    assert.deepEqual(saved.map((path) => readFileSync(path, 'utf8')), [file, second]);
    assert.equal(existsSync(join(captureDir, file)), false);

    const pressed = chosen;
    chosen = join(dir, 'drive');
    mkdirSync(chosen);
    await shoot('later', async () => { await o.call('photo.folder'); });
    assert.equal(saved.at(-1), join(pressed, 'Endfield-aster-20261120-101010-3.png'), 'the folder of the press');

    // A dance with a filter of its own begins: the picked one stays.
    worn = 'warm';
    a.got.length = 0;
    a.send({ type: 'action_played', play_id: 'p', id: 'mmd_a', phase: 'started', reason: null });
    assert.ok(await until(1, () => a.last('set_render')?.filter === 'cold'));
    a.got.length = 0;
    await o.call('photo.close');
    assert.deepEqual(poses, ['pose', 'sit']);
    assert.ok(await until(1, () => a.last('set_render')?.filter === 'warm'));
    rmSync(chosen, { recursive: true });
    o.overlay.begin();
    await assert.rejects(shoot('kept'), (e: BridgeFailure) => e.detail === `所选文件夹无法写入，照片留在 ${captureDir}`);
    assert.deepEqual([saved.length, readFileSync(join(captureDir, file), 'utf8')], [3, 'kept'], 'the chosen folder is gone');
    // Closed before she took the pose.
    const answer = Promise.withResolvers<void>();
    posed = answer.promise;
    const asked = o.call('photo.pose', 'pose');
    await o.call('photo.close');
    answer.resolve();
    await asked;
    assert.deepEqual(poses.slice(2), ['pose', 'sit']);
    a.close();
  } finally {
    o.overlay.stop();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the panel follows her: a filter she refuses, a layer she takes off, another character, a press while the folder window is open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'photo-h-')), captureDir = join(dir, 'captures'), folder = join(dir, 'chosen');
  for (const d of [captureDir, folder]) mkdirSync(d);
  const poses: (string | null)[] = [], sent: unknown[] = [], calls: string[] = [], shown: PhotoOverlayState[] = [];
  let heard: (e: unknown) => void = () => {}, press: (at: { x: number; y: number }) => void = () => {};
  let list = [{ id: 'weapon', title: '拿武器' }];
  const o = overlayWith({
    link: { capabilities: ['capture'], on: (l: typeof heard) => { heard = l; return () => {}; }, capture: async () => ({ file: 'a.png', width: 1, height: 1 }),
      sendSetRender: (p: { filter: string }, done: (r: unknown) => void) => { sent.push(p.filter); done({ ok: p.filter !== 'broken', reason: 'invalid' }); } } as unknown as PhotoPorts['link'],
    captureDir, captureSaved: () => {}, log: () => {}, filter: () => 'film', folder: () => folder,
    pickFolder: async () => { press({ x: 1, y: 1 }); return false; },
    poses: { list: () => list, current: () => 'sit', set: async (id) => { poses.push(id); } },
  }, calls, (l) => { press = l; });
  o.overlay.states.subscribe((e) => shown.push(JSON.parse(e.data) as PhotoOverlayState));
  try {
    o.overlay.begin();
    await o.call('photo.filter', 'cold');
    await assert.rejects(async () => o.call('photo.filter', 'broken'), { code: 'failed' });
    assert.deepEqual([shown.at(-1)!.filter, sent], ['film', ['cold', 'broken', 'film']]);
    list = [];
    heard({ kind: 'layers', event: { kind: 'changed', hidden: ['weapon'] } });
    assert.deepEqual(shown.at(-1)!.poses, []);
    list = [{ id: 'sit', title: '坐' }];
    o.overlay.posesChanged();
    assert.deepEqual(shown.at(-1)!.poses, list);
    await o.call('photo.folder');
    assert.equal(o.overlay.open, true);

    writeFileSync(join(captureDir, 'a.png'), 'picture');
    chmodSync(captureDir, 0o500); // a picture that cannot leave its folder is still in the chosen one
    assert.deepEqual(await o.call('photo.capture', 100), { file: 'a.png', width: 1, height: 1 });
    chmodSync(captureDir, 0o700);

    list = [{ id: 'sit', title: '坐' }];
    heard({ kind: 'message', message: { type: 'actions' } });
    await o.call('photo.pose', 'sit');
    heard({ kind: 'character', event: { kind: 'changed', id: 'birch' } });
    press({ x: 1, y: 1 });
    assert.equal(o.overlay.open, false);
    assert.deepEqual(poses, ['sit'], 'the pose the first character had is not for the second');
  } finally {
    o.overlay.stop();
    chmodSync(captureDir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a slow drive holds up only its own picture: the page closes and opens meanwhile, and does not take that one for its own', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'photo-s-')), captureDir = join(dir, 'captures'), folder = join(dir, 'drive'), file = 'a.png';
  for (const d of [captureDir, folder]) mkdirSync(d);
  writeFileSync(join(captureDir, file), 'picture');
  const { copyFileSync } = fs, { copyFile } = fs.promises;
  mock.method(fs, 'copyFileSync', (...a: Parameters<typeof copyFileSync>) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    copyFileSync(...a);
  });
  mock.method(fs.promises, 'copyFile', (...a: Parameters<typeof copyFile>) => sleep(300).then(() => copyFile(...a)));
  syncBuiltinESMExports();
  const o = overlayWith({
    link: { capabilities: ['capture'], on: () => () => {}, sendSetRender: () => {}, capture: async () => ({ file, width: 1080, height: 1920 }) } as unknown as PhotoPorts['link'],
    captureDir, captureSaved: () => {}, log: () => {}, filter: () => 'warm', folder: () => folder, pickFolder: async () => false,
    poses: { list: () => [], current: () => null, set: async () => {} },
  });
  let beats = 0;
  const heart = setInterval(() => { beats += 1; }, 10);
  try {
    o.overlay.begin();
    const shot = o.call('photo.capture', 100);
    await o.call('photo.close');
    o.overlay.begin();
    await shot;
    assert.ok(beats >= 5, `the main loop ran ${beats} times in the 300 ms`);
    assert.deepEqual([readFileSync(join(folder, file), 'utf8'), existsSync(join(captureDir, file))], ['picture', false]);
    assert.throws(() => o.call('photo.reveal'), (e: BridgeFailure) => e.code === 'failed');
  } finally {
    clearInterval(heart);
    mock.restoreAll();
    syncBuiltinESMExports();
    o.overlay.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
