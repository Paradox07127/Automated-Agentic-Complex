// The link's fps tier, over a fake renderer's connection: she runs at `interactive` 60 under the user's cap; hiding or a
// pause sends `paused` 0, showing or resuming `interactive` 60 again, and her drags send no tier.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

const UNIX_LINK = process.platform === 'win32' ? "the fake avatar connects to the link's Unix socket, macOS's C3 transport" : false;

test('hidden or paused she gets paused 0, shown or resumed interactive 60; a drag sends nothing', { skip: UNIX_LINK }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fps-'));
  const link = new HostLink({ path: join(dir, 'run/avatar.sock'), transport: 'unix', pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 45, batteryLow: true }), log: () => {} });
  await link.start();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['playback'] });
    const tiers = () => a.got.filter((m) => m.type === 'fps_tier').map((m) => `${String(m.tier)} ${String(m.fps)} ${String(m.user_fps)}`);
    assert.ok(await until(2, () => tiers().length === 1));
    a.send({ type: 'drag', phase: 'begin' });
    a.send({ type: 'drag', phase: 'end' });
    await sleep(300);
    assert.deepEqual(tiers(), ['interactive 60 45']);
    link.setVisible(false);
    link.setVisible(true);
    link.setSystemPaused(true);
    link.setSystemPaused(false);
    assert.ok(await until(1, () => tiers().length === 5), `${tiers()}`);
    assert.deepEqual(tiers().slice(1), ['paused 0 45', 'interactive 60 45', 'paused 0 45', 'interactive 60 45']);
  } finally {
    a.socket.destroy();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
