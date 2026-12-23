import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PageSession } from '../src/common/page.ts';
import type { ScreenInfo } from '../src/common/placement.ts';
import { PhotoOverlayWindow, type PhotoTarget } from '../src/main/camera/photo-overlay.ts';
import { CAPTURE_OFFERS, linkAvatarHost } from '../src/main/renderer/avatar-host.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { fakeWindow } from './fake-window.ts';
import { until } from './wait.ts';


const MAIN: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };

function overlayWith(link: PhotoTarget) {
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const overlay = new PhotoOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/photo', makeWindow: () => fakeWindow(43).win,
    // Main screen 900 high, y down.
    toDip: (r) => ({ x: r.x, y: 900 - (r.y + r.h), width: r.w, height: r.h }),
    fromC3: (b) => b, screens: () => [MAIN], cursor: () => ({ x: 0, y: 0 }),
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    figure: () => ({ x: 700, y: 300, w: 180, h: 280 }), link, copyCapture: async () => true, revealCapture: () => {},
  });
  return { overlay, call: (op: string) => ops.get(op)!([], new PageSession(() => {})) };
}

test('over C3: photo.capture sends `capture` and answers her `captured`', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'photo-l-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, cursor: () => ({ x: 1150, y: 1200 }), offers: CAPTURE_OFFERS });
  await link.start();
  link.rendererStarted();
  const saved: string[] = [];
  const captureDir = join(dir, 'Pictures', 'Agentic Complex');
  const o = overlayWith(linkAvatarHost(link, () => true, { captureDir, captureSaved: (file) => saved.push(file) }));
  try {
    const a = new FakeAvatar(link);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['ack', 'render_live', 'photo', 'capture'] });
    assert.ok(await until(2, () => link.hello?.pid === 99));

    assert.equal(o.overlay.begin(), true);
    const shot = o.call('photo.capture') as Promise<unknown>;
    assert.ok(await until(1, () => a.last('capture') !== undefined));
    const req = a.last('capture')!.req;
    assert.ok(existsSync(captureDir));
    a.send({ type: 'ack', req, ok: true });
    a.send({ type: 'captured', req, file: 'Endfield-aster-20261120-101010.png', width: 1080, height: 1920 });
    assert.deepEqual(await shot, { file: 'Endfield-aster-20261120-101010.png' });
    assert.deepEqual(saved, ['Endfield-aster-20261120-101010.png']);

    a.close();
  } finally {
    o.overlay.stop();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
