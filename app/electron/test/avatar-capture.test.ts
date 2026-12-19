// `avatar.state.clickThroughAll` and `avatar.onStats.cpuPercent` against fake links.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import type { Actions, AvatarHello, C3Message, MotionOverridesReceipt, Stats } from '../src/common/c3.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { type AvatarHost, CpuSampler } from '../src/main/ops/avatar.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { psCpuSeconds } from '../src/main/platform/index.ts';
import { type AvatarLink, linkAvatarHost } from '../src/main/renderer/avatar-host.ts';
import { type CommandResult, HostLink, type LinkEvent, type MotionOverrides } from '../src/main/renderer/link.ts';
import { FakeAvatar } from './fake-avatar.ts';
import { until } from './wait.ts';

const UNIX_LINK = process.platform === 'win32' ? "the fake avatar connects to the link's Unix socket, macOS's C3 transport" : false;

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

test('avatar.state reports the link\'s click-through all and speaking', async () => {
  const link = new FakeLink();
  const f = fixture(linkAvatarHost(link, () => true));
  try {
    assert.equal(((await f.call('avatar.state')) as Record<string, unknown>).clickThroughAll, false);
    link.clickThroughAll = true;
    assert.equal(((await f.call('avatar.state')) as Record<string, unknown>).clickThroughAll, true);
    assert.equal(((await f.call('avatar.state')) as Record<string, unknown>).speaking, false);
    link.speaking = true;
    assert.equal(((await f.call('avatar.state')) as Record<string, unknown>).speaking, true);
  } finally {
    f.done();
  }
});

test('avatar.details livePose: null before a hello, true only when the renderer and the link both list live_pose', async () => {
  const link = new FakeLink();
  const f = fixture(linkAvatarHost(link, () => true));
  const livePose = async () => ((await f.call('avatar.details')) as Record<string, unknown>).livePose;
  try {
    assert.equal(await livePose(), false, 'the renderer does not list it');
    link.hello = { ...link.hello!, capabilities: [...link.hello!.capabilities, 'live_pose'] };
    assert.equal(await livePose(), false, 'the link does not list it');
    link.companionCapabilities = [...link.companionCapabilities, 'live_pose'];
    assert.equal(await livePose(), true);
    link.hello = null;
    assert.equal(await livePose(), null);
  } finally {
    f.done();
  }
});

test('CpuSampler is ProcessSampler.sample for one process: the CPU share of one core since the last read; a new pid, an unread process or a still clock start over', () => {
  const s = new CpuSampler();
  assert.equal(s.sample(7, 10, 100), null);
  assert.equal(s.sample(7, 10.5, 101), 0.5);
  assert.equal(s.sample(7, 12.5, 102), 2);
  assert.equal(s.sample(7, 12, 103), 0, 'never below 0');
  assert.equal(s.sample(7, 12, 103), null, 'the clock did not move');
  assert.equal(s.sample(7, 12.25, 104), 0.25);
  assert.equal(s.sample(8, 1, 105), null, 'another process');
  assert.equal(s.sample(8, null, 106), null, 'unread');
  assert.equal(s.sample(8, 2, 107), null, 'the unread one dropped the history');
  assert.equal(s.sample(undefined, 2, 108), null, 'not running');
});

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

test('psCpuSeconds reads a process\'s user + system CPU time asynchronously from ps; a gone process is null', { skip: process.platform === 'win32' ? 'ps is macOS\'s' : false }, async () => {
  const t = await psCpuSeconds(process.pid, () => {});
  assert.ok(t !== null && t > 0, `${t}`);
  assert.equal(await psCpuSeconds(99_999_999, () => {}), null);
  assert.equal(await psCpuSeconds(0, () => {}), null);
});

test('over C3: click-through all pins cursor.hit false', { skip: UNIX_LINK }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-l-'));
  const link = new HostLink({ path: join(dir, 'run/avatar.sock'), transport: 'unix', pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, cursor: () => ({ x: 1150, y: 1200 }) });
  await link.start();
  const f = fixture(linkAvatarHost(link, () => true));
  try {
    const a = new FakeAvatar(link);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['ack'] });
    assert.ok(await until(2, () => link.hello?.pid === 99));
    a.send({ type: 'window_frame', frame: { x: 1000, y: 1000, w: 300, h: 400 } });
    a.send({ type: 'hit_capsules', space: 'global', capsules: [{ a: [1150, 1100], b: [1150, 1300], r: 40 }] });
    assert.ok(await until(1, () => a.last('cursor')?.hit === true));

    link.clickThroughAll = true;
    assert.ok(await until(1, () => a.last('cursor')?.hit === false), 'click-through all');
    link.clickThroughAll = false;
    assert.ok(await until(1, () => a.last('cursor')?.hit === true), 'off again');
    a.socket.destroy();
  } finally {
    link.stop();
    f.done();
    rmSync(dir, { recursive: true, force: true });
  }
});
