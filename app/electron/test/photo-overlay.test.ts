import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BridgeFailure } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { photoFolder, savePhotoFolder } from '../src/main/placement/store.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { PhotoOverlayWindow, type PhotoPorts } from '../src/main/camera/photo-overlay.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { fakeWindow } from './fake-window.ts';
import { until } from './wait.ts';

const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };

function overlayWith(ports: PhotoPorts) {
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const overlay = new PhotoOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/photo', makeWindow: () => fakeWindow(43).win,
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }),
    fromC3: (b) => b, screens: () => [MAIN], cursor: () => ({ x: 0, y: 0 }),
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
  const saved: string[] = [], poses: (string | null)[] = [];
  const captureDir = join(dir, 'Pictures', 'Agentic Complex');
  let chosen = join(dir, 'chosen');
  mkdirSync(chosen);
  let held: string | null = 'sit', posed = Promise.resolve();
  const o = overlayWith({
    link, captureDir, captureSaved: (path) => saved.push(path), log: () => {}, filter: () => 'warm',
    folder: () => photoFolder(dir) ?? captureDir, pickFolder: async () => { savePhotoFolder(dir, chosen); return true; },
    poses: { list: () => [{ id: 'sit', title: '坐' }, { id: 'pose', title: '拍照姿势' }], current: () => held, set: async (id) => {
      poses.push(id);
      await posed;
      held = id;
    } },
  });
  try {
    const a = new FakeAvatar(link);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['capture'] });
    assert.ok(await until(2, () => link.hello?.pid === 99));

    assert.equal(o.overlay.begin(), true);
    await o.call('photo.pose', 'pose');
    await o.call('photo.filter', 'cold');
    await o.call('photo.folder');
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
