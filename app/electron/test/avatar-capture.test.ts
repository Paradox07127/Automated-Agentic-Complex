// `avatar.state.clickThroughAll` and `avatar.onStats.cpuPercent` against fake links.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import type { Actions, AvatarHello, C3Message, MotionOverridesReceipt, Stats } from '../src/common/c3.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { type AvatarHost } from '../src/main/ops/avatar.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { type AvatarLink, linkAvatarHost } from '../src/main/renderer/avatar-host.ts';
import { type CommandResult, HostLink, type LinkEvent, type MotionOverrides } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { until } from './wait.ts';
import { ProcessHistory } from '../src/main/ops/supervisor.ts';


type Shot = { file: string; width: number; height: number };

/** A handshaken renderer as the ops see it. */
class FakeLink implements AvatarLink {
  hello: AvatarHello | null = { v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, capabilities: ['ack', 'render_live', 'photo', 'capture'] };
  companionCapabilities = ['render_live', 'photo', 'capture'];
  hidden = false;
  currentCharacter: string | null = 'si';
  currentAppearance = null;
  appearances = [];
  layers = [];
  hiddenLayers = [];
  lastStats: Stats | null = null;
  lastPipeline = null;
  lastPlacement = null;
  clickThroughAll = false;
  speaking = false;

  stopSpeech() { return true; }
  async actions(): Promise<Actions> { return { v: 1, type: 'actions', character: 'si', switches: {}, actions: [] }; }
  async playAction() {}
  playListed() { return null; }
  stopAction() {}
  actionProgress = null;
  async controlAction() {}
  async setMotionOverrides(character: string, _o: MotionOverrides): Promise<MotionOverridesReceipt> {
    return { req: 1, character, applied: { chains: 0, pools: 0, blend_in: 0 }, adjusted: [], truncated: false };
  }
  playChain(_p: string, _c: string, _s: string, _speed?: number, _r?: (r: CommandResult) => void) { return false; }
  send(_m: C3Message) { return true; }
  on(_l: (e: LinkEvent) => void) { return () => {}; }
  async capture(): Promise<Shot> { return { file: 'Endfield-si-20261120-101010.png', width: 1080, height: 1920 }; }
}

interface Fixture {
  dir: string; calls: string[]; ops: ReturnType<typeof registry>;
  call(op: string, ...args: unknown[]): Promise<unknown>;
  done(): void;
}

function fixture(avatar: AvatarHost | null, extra: Partial<OpsContext> = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'capture-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ mute: false }));
  const calls: string[] = [];
  const ctx: OpsContext = {
    platform: 'mac', feedSource: null, components: () => [], processHistory: new ProcessHistory(),
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null, store: null,
    diag: null, avatar,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => {}, avatar: () => ({ kind: 'running' }) },
    library: null, confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} }, clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource,
    log: (line) => calls.push(`log ${line}`), ...extra,
  };
  const ops = registry(ctx), page = new PageSession(() => {});
  return {
    dir, calls, ops,
    call: async (op, ...args) => {
      const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
      return reply.ok ? reply.value : { error: reply.error };
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('avatar.onStats: cpuPercent is the renderer process\'s share of one core ×100 through the cpuSeconds port', async () => {
  const link = new FakeLink();
  link.lastStats = { v: 1, type: 'stats', fps: 50, frame_ms_p95: 21, gpu_ms: null, gpu_load: 'settings' };
  const read: number[] = [];
  const supervisor = { state: () => ({ kind: 'running' }) as const, pid: () => 1, restart: () => {}, restartSoon: () => {}, avatar: () => ({ kind: 'running' }) as const,
    avatarPid: () => 77 };
  // A process that uses a quarter of a core.
  const sampled = fixture(linkAvatarHost(link, () => true), { supervisor, cpuSeconds: (pid) => {
    read.push(pid);
    return performance.now() / 1000 / 4;
  } });
  const unsampled = fixture(linkAvatarHost(link, () => true), { supervisor });
  const pushes = (f: Fixture) => {
    const pushed: Record<string, unknown>[] = [];
    const page = new PageSession((_id, stream, kind, payload) => {
      if (stream === 'avatar.onStats' && kind === 'event') pushed.push(JSON.parse(payload!.data) as Record<string, unknown>);
    });
    return { pushed, page, reply: handle('main', { mainFrame: true, origin: ORIGIN }, { op: 'avatar.onStats', args: [1] }, f.ops, page) };
  };
  const a = pushes(sampled), b = pushes(unsampled);
  try {
    assert.deepEqual(await a.reply, { ok: true, value: null });
    assert.deepEqual(await b.reply, { ok: true, value: null });
    assert.ok(await until(2.5, () => a.pushed.length >= 2 && b.pushed.length >= 2), `${a.pushed.length} ${b.pushed.length}`);
    assert.deepEqual(a.pushed[0], { fps: 50, frameMs: 20, cpuPercent: 0, frameMsP95: 21, gpuLoad: 'settings' });
    assert.ok(Math.abs((a.pushed[1]!.cpuPercent as number) - 25) < 1, `${a.pushed[1]!.cpuPercent}`);
    assert.ok(read.length >= 2 && read.every((p) => p === 77));
    assert.deepEqual(b.pushed.slice(0, 2).map((p) => p.cpuPercent), [0, 0]);
  } finally {
    a.page.end();
    b.page.end();
    sampled.done();
    unsampled.done();
  }
});

test('avatar.onGpuLoad: the stack and the main window get gpuLoad alone, once while it stays through a minute of changing stats and on the tick it changes', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const link = new FakeLink();
  link.lastStats = { v: 1, type: 'stats', fps: 60, frame_ms_p95: 17, gpu_ms: 4, gpu_load: 'background' };
  const f = fixture(linkAvatarHost(link, () => true));
  const pushed: { surface: string; value: unknown }[] = [];
  const pages = (['stack', 'main'] as const).map((surface) => {
    const page = new PageSession((_id, stream, kind, payload) => {
      if (stream === 'avatar.onGpuLoad' && kind === 'event') pushed.push({ surface, value: JSON.parse(payload!.data) });
    });
    return { surface, page, reply: handle(surface, { mainFrame: true, origin: ORIGIN }, { op: 'avatar.onGpuLoad', args: [1] }, f.ops, page) };
  });
  try {
    for (const p of pages) assert.deepEqual(await p.reply, { ok: true, value: null }, p.surface);
    for (let s = 0; s < 60; s += 1) {
      link.lastStats = { ...link.lastStats, fps: 50 + (s % 11), frame_ms_p95: 16 + (s % 7), gpu_ms: 3 + (s % 5) / 2 };
      mock.timers.tick(1000);
    }
    const background = { gpuLoad: 'background' };
    assert.deepEqual(pushed, [{ surface: 'stack', value: background }, { surface: 'main', value: background }], 'once each in 60 s');
    pushed.length = 0;
    link.lastStats = { ...link.lastStats, gpu_load: null };
    mock.timers.tick(1000);
    assert.deepEqual(pushed.map((p) => p.value), [{ gpuLoad: null }, { gpuLoad: null }], 'on the tick it went');
    link.lastStats = { ...link.lastStats, gpu_load: 'settings' };
    mock.timers.tick(1000);
    assert.deepEqual(pushed.slice(2).map((p) => p.value), [{ gpuLoad: 'settings' }, { gpuLoad: 'settings' }]);
  } finally {
    for (const p of pages) p.page.end();
    mock.timers.reset();
    f.done();
  }
});

test('over C3: click-through all pins cursor.hit false and avatar.state reports it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-l-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, cursor: () => ({ x: 1150, y: 1200 }) });
  await link.start();
  link.rendererStarted();
  const f = fixture(linkAvatarHost(link, () => true));
  try {
    const a = new FakeAvatar(link);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['ack'] });
    assert.ok(await until(2, () => link.hello?.pid === 99));
    a.send({ type: 'window_frame', frame: { x: 1000, y: 1000, w: 300, h: 400 }, scale: 1, window_number: 7 });
    a.send({ type: 'hit_capsules', frame: 1, space: 'global', capsules: [{ a: [1150, 1100], b: [1150, 1300], r: 40 }] });
    assert.ok(await until(1, () => a.last('cursor')?.hit === true));

    const reported = async () => ((await f.call('avatar.state')) as { clickThroughAll: boolean }).clickThroughAll;
    assert.equal(await reported(), false);
    link.clickThroughAll = true;
    assert.ok(await until(1, () => a.last('cursor')?.hit === false), 'click-through all');
    assert.equal(await reported(), true);
    link.clickThroughAll = false;
    assert.ok(await until(1, () => a.last('cursor')?.hit === true), 'off again');
    assert.equal(await reported(), false);
    a.close();
  } finally {
    link.stop();
    f.done();
    rmSync(dir, { recursive: true, force: true });
  }
});
