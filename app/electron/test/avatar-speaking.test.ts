// `AvatarState.speaking` over the host link as index.ts wires it: true while a speech she reported `started` has not ended,
// and `avatar.onState` pushes each change.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { registry } from '../src/main/ops/index.ts';
import { linkAvatarHost } from '../src/main/renderer/avatar-host.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { opsContext } from './ops-context.ts';
import { until } from './wait.ts';

test('an open speech makes avatar.state speaking until it ends, and avatar.onState pushes each change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'speak-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: false }), log: () => {}, onPlayback: () => {} });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  const pushed: boolean[] = [];
  const ctx = opsContext(dir, { avatar: linkAvatarHost(link, () => true) });
  const ops = registry(ctx);
  const page = new PageSession((_id, stream, kind, payload) => {
    if (stream === 'avatar.onState' && kind === 'event') pushed.push((JSON.parse(payload!.data) as { speaking: boolean }).speaking);
  });
  const call = async (op: string, ...args: unknown[]) => {
    const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    return reply.ok ? reply.value : { error: reply.error };
  };
  const speaking = async () => ((await call('avatar.state')) as { speaking: boolean }).speaking;
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['playback'] });
    assert.ok(await until(2, () => link.connected));
    assert.equal(await call('avatar.onState', 1), null);
    assert.ok(await until(1, () => pushed.length === 1));
    assert.deepEqual(pushed, [false]);
    assert.equal(await speaking(), false);
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    assert.ok(await until(1, async () => await speaking()));
    assert.ok(await until(2, () => pushed.length === 2), `${pushed}`);
    assert.deepEqual(pushed, [false, true]);
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'ended', sample: 48000, rate: 48000 });
    assert.ok(await until(1, async () => !(await speaking())));
    assert.ok(await until(2, () => pushed.length === 3), `${pushed}`);
    assert.deepEqual(pushed, [false, true, false]);
  } finally {
    await call('events.unsubscribe', 1);
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
