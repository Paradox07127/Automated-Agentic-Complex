import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { PushSource } from '../src/common/push.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { characterOps, endLiveFollows } from '../src/main/ops/character.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { previewOps } from '../src/main/ops/preview.ts';
import { type GeneratedFiles, PreviewController, type PreviewView } from '../src/main/preview/controller.ts';
import type { MotionLibrary } from '../src/main/preview/library.ts';
import { type PreviewSelection, PreviewSession } from '../src/main/preview/session.ts';
import { FakeLiveSocket } from './fake-live-socket.ts';
import { opsContext } from './ops-context.ts';
import { settle } from './wait.ts';

class FakeView implements PreviewView {
  loads: PreviewSelection[] = [];
  readonly progress = new PushSource('progress');
  readonly position = new PushSource('position');
  place(): void {}
  async load(s: PreviewSelection): Promise<boolean> { this.loads.push(s); return true; }
  async sequence(): Promise<void> {}
  view(): void {}
  look(): void {}
  hide(): void {}
  control(): void {}
  camera(): void {}
  setVolume(): void {}
  onReload(): void {}
  packagesChanged(): void {}
}

const library: MotionLibrary = { package: '/b.acchar', overlay: null, character: 'si',
  clips: [{ clip: 'A_idle', actionID: null }, { clip: 'A_wave', actionID: 'wave' }] };
const rect = { x: 0, y: 0, w: 300, h: 400 };

const sender = { mainFrame: true, origin: ORIGIN };
let dir: string, server: Server;
/** agentd's answers by `METHOD /path`. */
const answers = new Map<string, Buffer>();
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'expressions-'));
  server = createServer((req, res) => {
    const body = answers.get(`${req.method} ${req.url}`);
    res.writeHead(body ? 200 : 404).end(body ?? '{"error":"not_found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  mkdirSync(join(dir, 'agentd'));
  writeFileSync(join(dir, 'agentd', 'ui-runtime.json'), JSON.stringify({ base_url: `http://127.0.0.1:${port}`, ui_token: 'token' }));
});

after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const context = (preview: OpsContext['preview'] = null) => {
  const base = opsContext(dir);
  return { ...base, agentd: new AgentdClient(join(dir, 'agentd', 'ui-runtime.json')), preview, library: { ...base.library, catalog: join(dir, 'library', 'current.json') } };
};
const call = (ctx: OpsContext, op: string, args: unknown[], page = new PageSession(() => {})) =>
  handle('main', sender, { op, args }, new Map(Object.entries({ ...previewOps(ctx), ...characterOps(ctx) })), page);

test('avatar.preview.playGenerated plays the files agentd holds of the clip', async () => {
  const played: GeneratedFiles[] = [];
  const ctx = context({ playGenerated: async (fetch: () => Promise<GeneratedFiles>) => { played.push(await fetch()); return true; } } as unknown as OpsContext['preview']);
  const files = { meta: '/clips/meta.json', keys: '/clips/keys.bin' };
  answers.set('GET /motions/gm-0123456789abcdef/files', Buffer.from(JSON.stringify(files)));
  assert.deepEqual(await call(ctx, 'avatar.preview.playGenerated', ['gm-0123456789abcdef']), { ok: true, value: true });
  assert.deepEqual(played, [files]);
  const gone = await call(ctx, 'avatar.preview.playGenerated', ['gm-1111111111111111']) as { ok: boolean; error?: { code: string } };
  assert.equal(gone.error?.code, 'failed');
  for (const bad of ['gm-123', 'x', null, 3, '../gm-0123456789abcdef']) {
    const r = await call(ctx, 'avatar.preview.playGenerated', [bad]) as { ok: boolean; error?: { code: string } };
    assert.equal(r.error?.code, 'invalid_args', JSON.stringify(bad));
  }
});

test('avatar.preview.sequence passes on only what a renderer plays as it comes', async () => {
  const played: unknown[] = [];
  const ctx = context({ sequence: async (...s: unknown[]) => { played.push(s); } } as unknown as OpsContext['preview']);
  const sequence = (clips: string[], blend_s: number[]) => call(ctx, 'avatar.preview.sequence', [{ clips, blend_s }]) as Promise<{ ok: boolean; error?: { code: string } }>;
  assert.equal((await sequence(['A_idle', 'A_wave'], [2])).ok, true);
  for (const [clips, blends] of [[[], []], [Array(33).fill('A_idle'), Array(32).fill(0)], [['A_idle', 'A_wave'], []], [['A_idle', 'A_wave'], [2.1]]] as [string[], number[]][]) {
    assert.equal((await sequence(clips, blends)).error?.code, 'invalid_args', `${clips.length} clips, blends ${blends}`);
  }
  assert.deepEqual(played, [[['A_idle', 'A_wave'], [2]]]);
});

test('the dance page has her without her own room, before a dance is picked as well, and a dance repeats when asked to', async () => {
  const sent: Record<string, unknown>[] = [];
  const session = new PreviewSession<string>({ transport: { start() {}, stop() {}, send: (m: Record<string, unknown>) => sent.push(m) > 0 }, presenter: { active: true, clear() {}, present() {} }, log() {} });
  const view = new FakeView();
  view.load = async (s) => { await session.load(s); return true; };
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), modSettings: () => ({}), look: () => ({}), library: async () => library, dance: () => '/cache' });
  for (const [action, stage] of [[null, false], [null, true], ['mmd_a', true]] as const) {
    void c.show(rect, action, true, 0, stage).catch(() => {});
    await settle();
  }
  assert.deepEqual(sent.filter((m) => m.op === 'load').map((m) => [m.dance, m.room, m.loop]), [[undefined, true, undefined], [undefined, undefined, undefined], ['/cache', undefined, true]]);
  session.disconnect();
});

test('hiding her during the first frame cancels the preview without reporting a lost service', async () => {
  const view = new FakeView(), loading = Promise.withResolvers<void>(), frame = Promise.withResolvers<boolean>();
  const page = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), modSettings: () => ({}), look: () => ({}), library: async () => library, dance: () => '/cache' });
  view.load = () => { loading.resolve(); return frame.promise; };
  const shown = page.show(rect, null, false, 0);
  await loading.promise;
  page.hide('character hidden');
  frame.reject(new Error('the preview service went away'));
  assert.equal(await shown, false);
  await assert.rejects(page.show(rect, null, false, 1), /service went away/);
});

test('a generated clip deleted while it is on the stage gives way to the action at the next show', async () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), modSettings: () => ({}), look: () => ({}), library: async () => library, dance: () => '/cache' });
  await c.show(rect, 'wave', false, 1);
  const meta = join(dir, 'meta.json');
  writeFileSync(meta, '{}');
  await c.playGenerated(async () => ({ meta, keys: join(dir, 'keys.bin') }));
  rmSync(meta);
  await c.facial(null);
  assert.deepEqual(view.loads.map((s) => s.generated?.meta), [undefined, meta, undefined]);
});

test('of two generated clips clicked in a row the second plays, though the first one\'s files arrive last', async () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), modSettings: () => ({}), look: () => ({}), library: async () => library, dance: () => '/cache' });
  await c.show(rect, 'wave', false, 1);
  const files = (id: string): GeneratedFiles => ({ meta: join(dir, `${id}.json`), keys: join(dir, `${id}.bin`) });
  writeFileSync(files('b').meta, '{}');
  let arriveA!: (f: GeneratedFiles) => void, arriveB!: (f: GeneratedFiles) => void;
  const first = c.playGenerated(() => new Promise((resolve) => { arriveA = resolve; }));
  const second = c.playGenerated(() => new Promise((resolve) => { arriveB = resolve; }));
  arriveB(files('b'));
  assert.equal(await second, true);
  arriveA(files('a'));
  assert.equal(await first, false);
  assert.deepEqual(view.loads.map((s) => s.generated?.meta), [undefined, files('b').meta]);
});

/** The ops over sockets the test answers by hand; each picture is its number, the whole of it that plus 8, taken 40 ms after the one before. */
function liveOps() {
  const sockets: FakeLiveSocket[] = [], poses: unknown[] = [], active: boolean[] = [], held: unknown[] = [], stopped: string[] = [];
  let pictures = 0;
  const h = { gone: false, offline: false };
  const base = context();
  const ctx: OpsContext = { ...base,
    agentd: Object.assign(Object.create(base.agentd), { socket: (path: string) => {
      assert.equal(path, '/mocap/live/stream');
      if (h.offline) throw new Error('offline');
      sockets.push(new FakeLiveSocket());
      return sockets.at(-1);
    } }),
    mocapLive: {
      start: async () => {}, stop: (stream) => { stopped.push(stream); }, setActive: (on) => { active.push(on); },
      setHeld: (on) => { held.push([on, poses.length]); },
      frame: async (_stream, _part, whole) => {
        if (h.gone) throw new Error('stream_ended');
        const jpeg = new Uint8Array([++pictures]);
        return { jpeg, ...(whole && { whole: jpeg.map(n => n + 8) }), dt: .04, at: Date.now() - 5, time: 60 + pictures / 25 };
      },
      listSources: async () => [],
      sendLivePose: (pose) => { poses.push(pose); return true; },
    } };
  const ops = new Map(Object.entries({ ...previewOps(ctx), ...characterOps(ctx) })), page = new PageSession(() => {});
  const run = (op: string, args: unknown[]) => handle('main', sender, { op, args }, ops, page) as Promise<{ ok: true; value: Record<string, unknown> }>;
  return { run, sockets, poses, active, held, stopped, h };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));
/** The dt, part and JPEG byte of each picture sent; text messages as they are. */
const said = (socket: FakeLiveSocket) => socket.said.map((m) => typeof m === 'string' ? JSON.parse(m) : [0, 1, 2, 3, 4].map(i => m.readDoubleLE(8 * i)).concat(m.at(-1)!));

test('a live follow sends a picture each time agentd asks and every pose to her, the page taking only the newest', async () => {
  const { run, sockets, poses, active, held } = liveOps();
  await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
  const push = () => run('mocap.pushFrame', [{ streamId: 'live-1' }]);
  const first = push();
  const [socket] = sockets;
  assert.deepEqual(socket.said, [], 'nothing goes out before the stream is open');
  socket.open();
  await turn();
  assert.deepEqual(said(socket), [[.04, 0, 0, 1, 1, 1]]);
  socket.say({ next: [.25, 0, .75, 1] });
  await turn();
  assert.deepEqual(said(socket).slice(1), [[.04, .25, 0, .75, 1, 2]], 'the second picture, the part asked for, goes out before the pose of the first');
  const pose = (n: number) => ({ active: true, hips_node: 5, hips_pos: [0, n, 0], bones: [[5, 0, 0, 0, 1]], face: [['eye_open_l', 0.2]] });
  assert.deepEqual(held, [], 'the video has not got her body while the models load');
  socket.say({ held: true });
  socket.say({ detected_person: true, detected_face: true, has_hands: false, joints2d: [[.5, .25, 1]], legs: 0, pose: pose(1) });
  const { latencyMs, ...value } = (await first).value;
  assert.ok(Number(latencyMs) >= 5);
  assert.deepEqual(value, { ok: true, streamId: 'live-1', picture: { jpeg: 'CQ==', joints: [[.5, .25, 1]] }, dt: .04, detected: true, legs: false, detectedFace: true,
    faceControls: 1, delivered: true });
  // Two more poses while the page is busy: she gets both, the page the last.
  socket.say({ next: [0, 0, 1, 1] });
  await turn();
  socket.say({ detected_person: true, pose: pose(2) });
  socket.say({ detected_person: true, pose: pose(3) });
  assert.deepEqual(poses, [1, 2, 3].map((n) => ({ ...pose(n), time: 60 + n / 25 })), 'each with the time of its own picture');
  assert.equal((await push()).value.dt, .04);
  socket.say({ held: false });
  assert.deepEqual(held, [[true, 0], [false, 3]], 'as agentd tells it, before the first pose');
  // The preview the page did not take in time stays, with the joints of its own picture.
  await new Promise((resolve) => setTimeout(resolve, 40));
  for (const _ of [1, 2]) {
    socket.say({ next: [0, 0, 1, 1] });
    await turn();
  }
  socket.say({ detected_person: true, joints2d: [[.1, .1, 1]], pose: pose(4) });
  socket.say({ detected_person: true, joints2d: [[.9, .9, 1]], pose: pose(5) });
  assert.deepEqual((await push()).value.picture, { jpeg: 'DA==', joints: [[.1, .1, 1]] });
  assert.equal(sockets.length, 1);
  assert.deepEqual((await run('mocap.stopLive', [{ streamId: 'live-1' }])).value, { ok: true, streamId: 'live-1' });
  assert.equal(socket.readyState, WebSocket.CLOSED);
  assert.deepEqual([poses.at(-1), active], [{ active: false }, [true, false]]);
});

test('a live follow ends with the reason of agentd, of the capture or of the lost stream, and gives up the screen and her pose at once', async () => {
  const beforeOpen = liveOps();
  await beforeOpen.run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
  beforeOpen.h.offline = true;
  assert.equal((await beforeOpen.run('mocap.pushFrame', [{ streamId: 'live-1' }])).value.reason, 'offline');
  assert.deepEqual([beforeOpen.stopped, beforeOpen.poses, beforeOpen.active], [['live-1'], [{ active: false }], [true, false]]);
  for (const [reason, fail] of [
    ['no_service', (s: FakeLiveSocket) => s.say({ error: 'no_service' })],
    ['offline', (s: FakeLiveSocket) => s.close()],
    ['capture_unavailable', (s: FakeLiveSocket, h: { gone: boolean }) => { h.gone = true; s.say({ next: [0, 0, 1, 1] }); }],
  ] as const) {
    const { run, sockets, poses, active, stopped, h } = liveOps();
    await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
    const waiting = run('mocap.pushFrame', [{ streamId: 'live-1' }]);
    sockets[0].open();
    await turn();
    fail(sockets[0], h);
    await turn();
    const released = [['live-1'], [{ active: false }], [true, false]];
    assert.deepEqual([stopped, poses, active], released, reason);
    const ended = { ok: false, streamId: 'live-1', reason };
    assert.deepEqual((await waiting).value, ended);
    assert.deepEqual((await run('mocap.pushFrame', [{ streamId: 'live-1' }])).value, ended);
    assert.equal(sockets[0].readyState, WebSocket.CLOSED);
    await run('mocap.stopLive', [{ streamId: 'live-1' }]);
    assert.deepEqual([stopped, poses, active], released, 'once');
  }
});

test('a pose agentd sends after mocap.stopLive does not reach her; the next follow\'s poses do, and a late stop of the old one leaves it', async () => {
  const { run, sockets, poses } = liveOps();
  const pose = { active: true, hips_node: 5, hips_pos: [0, 0.9, 0], bones: [] };
  await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
  const late = run('mocap.pushFrame', [{ streamId: 'live-1' }]);
  sockets[0].open();
  await turn();
  await run('mocap.stopLive', [{ streamId: 'live-1' }]);
  sockets[0].say({ detected_person: true, pose });
  assert.deepEqual((await late).value, { ok: false, streamId: 'live-1', reason: 'stream_ended' });
  assert.deepEqual(poses, [{ active: false }]);
  await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-2' }]);
  assert.equal((await run('mocap.pushFrame', [{ streamId: 'live-1' }])).value.reason, 'stream_ended');
  const next = run('mocap.pushFrame', [{ streamId: 'live-2' }]);
  await run('mocap.stopLive', [{ streamId: 'live-1' }]);
  sockets[1].open();
  await turn();
  sockets[1].say({ detected_person: true, pose });
  assert.equal((await next).value.delivered, true);
  assert.deepEqual(poses, [{ active: false }, { ...pose, time: 60.08 }]);
});

test('a lock, pause or display change ends the live follow at once: a pose agentd sends after it does not reach her', async () => {
  for (const end of [true, false]) {
    const { run, sockets, poses, active, stopped } = liveOps();
    const pose = { active: true, hips_node: 5, hips_pos: [0, 0.9, 0], bones: [] };
    await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
    const waiting = run('mocap.pushFrame', [{ streamId: 'live-1' }]);
    sockets[0].open();
    await turn();
    if (end) endLiveFollows();
    sockets[0].say({ detected_person: true, pose });
    if (end) {
      assert.deepEqual((await waiting).value, { ok: false, streamId: 'live-1', reason: 'capture_unavailable' });
      assert.deepEqual([stopped, poses, active, sockets[0].readyState], [['live-1'], [{ active: false }], [true, false], WebSocket.CLOSED]);
    } else {
      assert.equal((await waiting).value.delivered, true);
      assert.deepEqual(poses, [{ ...pose, time: 60.04 }]);
      await run('mocap.stopLive', [{ streamId: 'live-1' }]);
    }
  }
});

test('the socket to agentd carries the token and no Origin', async () => {
  const asked = Promise.withResolvers<{ url?: string; authorization?: string; origin?: string }>();
  server.once('upgrade', (req, socket) => {
    asked.resolve({ url: req.url, authorization: req.headers.authorization, origin: req.headers.origin });
    socket.destroy();
  });
  const socket = context().agentd!.socket('/mocap/live/stream');
  const closed = new Promise((resolve) => socket.addEventListener('close', resolve));
  assert.deepEqual(await asked.promise, { url: '/mocap/live/stream', authorization: 'Bearer token', origin: undefined });
  await closed;
});
