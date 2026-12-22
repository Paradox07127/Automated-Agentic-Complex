// The character page's 表情 and 生成试播: the expression and the generated clip the controller loads, `avatar.preview.facial`
// and `avatar.preview.playGenerated` and `motion.tryGenerate` over agentd.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { PushSource } from '../src/common/push.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { hideOnClose } from '../src/main/main-window.ts';
import { characterOps, endLiveFollows } from '../src/main/ops/character.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { generatedClipDir, type PreviewHost, previewOps } from '../src/main/ops/preview.ts';
import { type GeneratedFiles, PreviewController, type PreviewView } from '../src/main/preview/controller.ts';
import type { MotionLibrary } from '../src/main/preview/library.ts';
import type { PreviewSelection } from '../src/main/preview/session.ts';
import { FOLLOW_FIRST_MS, FOLLOW_IDLE_MS } from '../src/main/stream/follow.ts';
import { FakeLiveSocket } from './fake-live-socket.ts';

class FakeView implements PreviewView {
  loads: PreviewSelection[] = [];
  readonly progress = new PushSource('progress');
  readonly position = new PushSource('position');
  place(): void {}
  async load(s: PreviewSelection): Promise<boolean> { this.loads.push(s); return true; }
  async sequence(): Promise<void> {}
  view(): void {}
  hide(): void {}
  control(): void {}
}

const library: MotionLibrary = { package: '/b.acchar', overlay: null, character: 'si',
  clips: [{ clip: 'A_idle', actionID: null }, { clip: 'A_wave', actionID: 'wave' }] };
const rect = { x: 0, y: 0, w: 300, h: 400 };

test('an expression goes to each load of her until it is set to null; another character loads without it', async () => {
  const view = new FakeView();
  let character = 'si';
  const c = new PreviewController({ view, avatar: () => ({ character, appearance: null }), modSettings: () => ({}), renderArgs: () => [], library: async () => library });
  assert.equal(await c.facial('A_facial_smile'), false, 'nothing is shown yet');
  assert.equal(view.loads.length, 0);
  await c.show(rect, 'wave', false, 1);
  await c.facial(null);
  assert.equal(await c.facial('A_facial_frown'), true);
  await c.show(rect, 'wave', false, 2);
  character = 'aster';
  await c.facial('A_facial_wink');
  character = 'si';
  await c.show(rect, null, false, 3);
  assert.deepEqual(view.loads.map((s) => [s.expression, s.clip, s.request]), [['A_facial_smile', 'A_wave', 1], [null, 'A_wave', 1],
    ['A_facial_frown', 'A_wave', 1], ['A_facial_frown', 'A_wave', 2], ['A_facial_wink', 'A_wave', 2], [null, null, 3]]);
});

const sender = { mainFrame: true, origin: ORIGIN };
let dir: string, server: Server;
/** agentd's answers by `METHOD /path`, each after `delayMs`. */
const answers = new Map<string, { status: number; body: Buffer | object; delayMs?: number }>();
const asked: { path: string; body: string }[] = [];
/** Called with each request's `METHOD /path` as agentd gets it. */
let onAsk: ((path: string) => void) | null = null;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'expressions-'));
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      asked.push({ path: `${req.method} ${req.url}`, body: Buffer.concat(chunks).toString('utf8') });
      onAsk?.(`${req.method} ${req.url}`);
      const answer = req.url === '/state' ? { status: 200, body: { character: 'si' } }
        : answers.get(`${req.method} ${req.url}`) ?? { status: 404, body: { error: 'not_found' } };
      setTimeout(() => {
        res.writeHead(answer.status, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.isBuffer(answer.body) ? answer.body : JSON.stringify(answer.body));
      }, 'delayMs' in answer ? answer.delayMs : 0);
    });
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
  rmSync(generatedClipDir(dir), { recursive: true, force: true });
});

const context = (preview: PreviewHost | null = null, idleTimeout?: number) => ({
  agentd: new AgentdClient(join(dir, 'agentd', 'ui-runtime.json'), idleTimeout), config: { supportDir: dir }, preview, switcher: null,
  library: { catalog: join(dir, 'library', 'current.json') },
}) as unknown as OpsContext;
const call = (ctx: OpsContext, op: string, args: unknown[], page = new PageSession(() => {})) =>
  handle('main', sender, { op, args }, new Map(Object.entries({ ...previewOps(ctx), ...characterOps(ctx) })), page);

test('avatar.preview.playGenerated writes the clip agentd has into a folder of its id, the last one kept, and plays those files', async () => {
  assert.equal(generatedClipDir(dir), join(dir, 'tmp', 'generated'));
  const played: GeneratedFiles[] = [];
  const host = { playGenerated: async (fetch: () => Promise<GeneratedFiles>) => { played.push(await fetch()); return true; },
    generatedFiles: () => played.at(-1) ?? null } as unknown as PreviewHost;
  const ctx = context(host);
  for (const [id, meta, keys] of [['gm-0123456789abcdef', '{"length":2}', 'KEYS1'], ['gm-fedcba9876543210', '{"length":3}', 'KEYS22']]) {
    answers.set(`GET /motions/${id}/meta`, { status: 200, body: Buffer.from(meta!) });
    answers.set(`GET /motions/${id}/keys`, { status: 200, body: Buffer.from(keys!) });
    assert.deepEqual(await call(ctx, 'avatar.preview.playGenerated', [id]), { ok: true, value: true });
    assert.equal(readFileSync(join(generatedClipDir(dir), id!, 'meta.json'), 'utf8'), meta);
    assert.equal(readFileSync(join(generatedClipDir(dir), id!, 'keys.bin'), 'utf8'), keys);
  }
  const files = (id: string) => ({ meta: join(generatedClipDir(dir), id, 'meta.json'), keys: join(generatedClipDir(dir), id, 'keys.bin') });
  assert.deepEqual(played, [files('gm-0123456789abcdef'), files('gm-fedcba9876543210')]);
  assert.ok(!existsSync(join(generatedClipDir(dir), 'gm-0123456789abcdef')), 'only the clip played last is kept');
  const gone = await call(ctx, 'avatar.preview.playGenerated', ['gm-1111111111111111']) as { ok: boolean; error?: { code: string } };
  assert.equal(gone.error?.code, 'failed');
  for (const bad of ['gm-123', 'x', null, 3, '../gm-0123456789abcdef']) {
    const r = await call(ctx, 'avatar.preview.playGenerated', [bad]) as { ok: boolean; error?: { code: string } };
    assert.equal(r.error?.code, 'invalid_args', JSON.stringify(bad));
  }
  assert.equal(played.length, 2);
});

test('avatar.preview.playGenerated does not play a clip whose files arrived after her character changed', async () => {
  const view = new FakeView();
  let character = 'si';
  const c = new PreviewController({ view, avatar: () => ({ character, appearance: null }), modSettings: () => ({}), renderArgs: () => [], library: async () => library });
  await c.show(rect, 'wave', false, 1);
  const id = 'gm-0123456789abcdef';
  answers.set(`GET /motions/${id}/meta`, { status: 200, body: Buffer.from('{"length":2}') });
  answers.set(`GET /motions/${id}/keys`, { status: 200, body: Buffer.from('KEYS') });
  onAsk = (path) => { if (path.endsWith('/keys')) character = 'aster'; };
  try {
    assert.deepEqual(await call(context(c), 'avatar.preview.playGenerated', [id]), { ok: true, value: false });
  } finally {
    onAsk = null;
  }
  assert.ok(view.loads.every((s) => s.generated === undefined), JSON.stringify(view.loads));
});

test('of two generated clips clicked in a row the second plays, though the first one\'s files arrive last', async () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), modSettings: () => ({}), renderArgs: () => [], library: async () => library });
  await c.show(rect, 'wave', false, 1);
  const files = (id: string): GeneratedFiles => ({ meta: `/g/${id}/meta.json`, keys: `/g/${id}/keys.bin` });
  let arriveA!: (f: GeneratedFiles) => void, arriveB!: (f: GeneratedFiles) => void;
  const first = c.playGenerated(() => new Promise((resolve) => { arriveA = resolve; }));
  const second = c.playGenerated(() => new Promise((resolve) => { arriveB = resolve; }));
  arriveB(files('b'));
  assert.equal(await second, true);
  arriveA(files('a'));
  assert.equal(await first, false);
  assert.deepEqual(view.loads.map((s) => s.generated?.meta), [undefined, '/g/b/meta.json']);
  assert.equal(await c.facial('A_facial_smile'), true);
  assert.equal(view.loads.at(-1)?.generated?.meta, '/g/b/meta.json');
});

test('the files of a generated clip clicked earlier do not remove those of the one clicked after it', async () => {
  const fetches: (() => Promise<GeneratedFiles>)[] = [];
  const host = { playGenerated: (fetch: () => Promise<GeneratedFiles>) => { fetches.push(fetch); return new Promise<boolean>(() => {}); },
    generatedFiles: () => null } as unknown as PreviewHost;
  const ops = new Map(Object.entries(previewOps(context(host)))), page = new PageSession(() => {});
  const [a, b] = ['gm-aaaaaaaaaaaaaaaa', 'gm-bbbbbbbbbbbbbbbb'];
  for (const id of [a, b]) {
    answers.set(`GET /motions/${id}/meta`, { status: 200, body: Buffer.from(`{"id":"${id}"}`) });
    answers.set(`GET /motions/${id}/keys`, { status: 200, body: Buffer.from(id) });
    void handle('main', sender, { op: 'avatar.preview.playGenerated', args: [id] }, ops, page);
  }
  assert.equal(fetches.length, 2);
  const filesB = await fetches[1]!();
  await fetches[0]!();
  assert.equal(readFileSync(filesB.keys, 'utf8'), b);
  assert.ok(existsSync(join(generatedClipDir(dir), a, 'keys.bin')));
});

test('a generated clip superseded while it downloads keeps the files of the clip still playing', async () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), modSettings: () => ({}), renderArgs: () => [], library: async () => library });
  await c.show(rect, 'wave', false, 1);
  const ctx = context(c), page = new PageSession(() => {});
  const [a, b, gone] = ['gm-a0a0a0a0a0a0a0a0', 'gm-b0b0b0b0b0b0b0b0', 'gm-c0c0c0c0c0c0c0c0'];
  for (const [id, delayMs] of [[a, 0], [b, 100]] as const) {
    answers.set(`GET /motions/${id}/meta`, { status: 200, body: Buffer.from(`{"id":"${id}"}`), delayMs });
    answers.set(`GET /motions/${id}/keys`, { status: 200, body: Buffer.from(id), delayMs });
  }
  assert.deepEqual(await call(ctx, 'avatar.preview.playGenerated', [a], page), { ok: true, value: true });
  // B is still downloading when the newest, C, fails: the controller turns B down and plays A on.
  const second = call(ctx, 'avatar.preview.playGenerated', [b], page);
  assert.equal((await call(ctx, 'avatar.preview.playGenerated', [gone], page) as { error?: { code: string } }).error?.code, 'failed');
  assert.deepEqual(await second, { ok: true, value: false });
  assert.equal(await c.facial('A_facial_smile'), true);
  const playing = view.loads.at(-1)!.generated!;
  assert.equal(playing.keys, join(generatedClipDir(dir), a, 'keys.bin'));
  assert.equal(readFileSync(playing.keys, 'utf8'), a);
});

test('mocap.captureVideo sends picked video handle to POST /mocap/capture and playGenerated reads mc-* clips', async () => {
  const played: GeneratedFiles[] = [];
  const host = { playGenerated: async (fetch: () => Promise<GeneratedFiles>) => { played.push(await fetch()); return true; },
    generatedFiles: () => played.at(-1) ?? null } as unknown as PreviewHost;
  const ctx = context(host);
  const clipId = 'mc-0123456789abcdef';
  const clip = {
    id: clipId,
    meta_sha256: 'a',
    keys_sha256: 'b',
    rig_sha256: 'c',
    length_s: 2.5,
    frames: 75,
    engine: 'instant',
    has_hands: true,
    has_face: true,
    face_frames: 70,
    quality: { finger_lateral_max_deg: 2.5, self_collision_frames: 0 },
    timing_ms: { total_ms: 820 },
  };
  answers.set('POST /mocap/capture', { status: 200, body: { clip } });
  answers.set(`GET /mocap/clips/${clipId}/meta`, { status: 200, body: Buffer.from('{"length":2.5}') });
  answers.set(`GET /mocap/clips/${clipId}/keys`, { status: 200, body: Buffer.from('EFKEY001MOCAP') });

  const page = new PageSession(() => {});
  page.picked.set('vid-1', { path: '/tmp/dance.mp4', purpose: 'mocap_video' });
  const r = await call(ctx, 'mocap.captureVideo', [{ handle: 'vid-1', engine: 'instant', includeHands: true, includeFace: true, animeStyle: true, maxSeconds: 10 }], page);
  assert.deepEqual(r, {
    ok: true,
    value: {
      ok: true,
      id: clipId,
      seconds: 2.5,
      frames: 75,
      engine: 'instant',
      hasHands: true,
      hasFace: true,
      faceFrames: 70,
      quality: { finger_lateral_max_deg: 2.5, self_collision_frames: 0 },
      timingMs: { total_ms: 820 },
    },
  });
  assert.deepEqual(JSON.parse(asked.at(-1)!.body), {
    video_path: '/tmp/dance.mp4',
    engine: 'instant',
    include_hands: true,
    include_face: true,
    anime_style: true,
    max_seconds: 10,
  });

  assert.deepEqual(await call(ctx, 'avatar.preview.playGenerated', [clipId]), { ok: true, value: true });
  assert.equal(readFileSync(join(generatedClipDir(dir), clipId, 'meta.json'), 'utf8'), '{"length":2.5}');
  assert.equal(readFileSync(join(generatedClipDir(dir), clipId, 'keys.bin'), 'utf8'), 'EFKEY001MOCAP');

  const badHandle = await call(ctx, 'mocap.captureVideo', [{ handle: 'missing' }], page);
  assert.deepEqual(badHandle, { ok: true, value: { ok: false, reason: 'invalid_handle' } });
  const urlOnly = await call(ctx, 'mocap.captureVideo', [{ url: 'https://example.com/dance.mp4' }], page) as { ok: boolean; error?: { code: string } };
  assert.equal(urlOnly.error?.code, 'invalid_args');
  const withUrl = await call(ctx, 'mocap.captureVideo', [{ handle: 'vid-1', url: 'https://example.com/dance.mp4', engine: 'auto' }], page);
  assert.equal((withUrl as { value: { ok: boolean } }).value.ok, true);
  assert.deepEqual(JSON.parse(asked.at(-1)!.body), { video_path: '/tmp/dance.mp4', engine: 'auto' });
  answers.set('POST /mocap/capture', { status: 409, body: { error: 'plugin_off' } });
  assert.deepEqual(await call(ctx, 'mocap.captureVideo', [{ handle: 'vid-1' }], page), { ok: true, value: { ok: false, reason: 'plugin_off' } });
});

/** The ops over sockets the test answers by hand; each picture is its number, the page's own 9. */
function liveOps() {
  const sockets: FakeLiveSocket[] = [], poses: unknown[] = [], active: boolean[] = [], stopped: string[] = [];
  let pictures = 0;
  const h = { gone: false, dt: .04 };
  const base = context();
  const ctx: OpsContext = { ...base,
    agentd: Object.assign(Object.create(base.agentd), { socket: (path: string) => {
      assert.equal(path, '/mocap/live/stream');
      sockets.push(new FakeLiveSocket());
      return sockets.at(-1);
    } }),
    mocapLive: {
      start: async () => {}, stop: (stream) => { stopped.push(stream); }, setActive: (on) => { active.push(on); },
      frame: async () => {
        if (h.gone) throw new Error('stream_ended');
        return { jpeg: new Uint8Array([++pictures]), dt: h.dt, at: Date.now() - 5 };
      },
      preview: async () => new Uint8Array([9]),
      listSources: async () => [{ id: 'window:42:0', name: 'Browser Video', kind: 'window', thumbnailDataUrl: 'data:image/png;base64,AA==' }],
      sendLivePose: (pose) => { poses.push(pose); return true; },
    } };
  const ops = new Map(Object.entries({ ...previewOps(ctx), ...characterOps(ctx) })), page = new PageSession(() => {});
  const run = (op: string, args: unknown[]) => handle('main', sender, { op, args }, ops, page) as Promise<{ ok: true; value: Record<string, unknown> }>;
  return { run, sockets, poses, active, stopped, h };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));
/** The dt, part and JPEG byte of each picture sent; text messages as they are. */
const said = (socket: FakeLiveSocket) => socket.said.map((m) => typeof m === 'string' ? JSON.parse(m) : [0, 1, 2, 3, 4].map(i => m.readDoubleLE(8 * i)).concat(m.at(-1)!));

test('a live follow sends a picture each time agentd asks and every pose to her, the page taking only the newest', async () => {
  const { run, sockets, poses, active } = liveOps();
  assert.deepEqual((await run('mocap.listSources', [])).value, [{ id: 'window:42:0', name: 'Browser Video', kind: 'window', thumbnailDataUrl: 'data:image/png;base64,AA==' }]);
  await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
  const flags = { include_hands: true, include_face: true, anime_style: true };
  const push = (o = {}) => run('mocap.pushFrame', [{ streamId: 'live-1', includeHands: true, includeFace: true, animeStyle: true, ...o }]);
  const first = push();
  const [socket] = sockets;
  assert.deepEqual(socket.said, [], 'nothing goes out before the stream is open');
  socket.open();
  await turn();
  assert.deepEqual(said(socket), [flags, [.04, 0, 0, 1, 1, 1]]);
  socket.say({ next: [.25, 0, .75, 1] });
  await turn();
  assert.deepEqual(said(socket).slice(2), [[.04, .25, 0, .75, 1, 2]], 'the second picture, the part asked for, goes out before the pose of the first');
  const pose = (n: number) => ({ active: true, hips_node: 5, hips_pos: [0, n, 0], bones: [[5, 0, 0, 0, 1]], face: [['eye_open_l', 0.2]] });
  const timing_ms = { analyze: 28.4, retarget: 1.9, total: 30.8 };
  socket.say({ detected_person: true, detected_face: true, has_hands: false, timing_ms, pose: pose(1) });
  const { latencyMs, ...value } = (await first).value;
  assert.ok(Number(latencyMs) >= 5);
  assert.deepEqual(value, { ok: true, streamId: 'live-1', preview: 'CQ==', dt: .04, detected: true, detectedFace: true, hasHands: false,
    hasFace: true, faceControls: 1, delivered: true, timingMs: timing_ms });
  // Two more poses while the page is busy: she gets both, the page the last.
  socket.say({ next: [0, 0, 1, 1] });
  await turn();
  socket.say({ detected_person: true, pose: pose(2) });
  socket.say({ detected_person: true, pose: pose(3) });
  assert.deepEqual(poses, [pose(1), pose(2), pose(3)]);
  assert.equal((await push({ includeHands: false })).value.dt, .04);
  assert.deepEqual(said(socket).at(-1), { ...flags, include_hands: false });
  assert.equal(sockets.length, 1);
  assert.deepEqual((await run('mocap.stopLive', [{ streamId: 'live-1' }])).value, { ok: true, streamId: 'live-1' });
  assert.equal(socket.readyState, WebSocket.CLOSED);
  assert.deepEqual([poses.at(-1), active], [{ active: false }, [true, false]]);
});

test("a live follow slower than four pictures a second gives agentd's retargeting at most 0.25 s, and the page the real interval", async () => {
  const { run, sockets, h } = liveOps();
  h.dt = .5;
  await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
  const first = run('mocap.pushFrame', [{ streamId: 'live-1' }]);
  const [socket] = sockets;
  socket.open();
  await turn();
  assert.equal((said(socket)[1] as number[])[0], .25);
  socket.say({ detected_person: true });
  assert.equal((await first).value.dt, .5);
  await run('mocap.stopLive', [{ streamId: 'live-1' }]);
});

test('a live follow ends with the reason of agentd, of the capture or of the lost stream, and gives up the screen and her pose at once', async () => {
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

test('a live follow counts from mocap.startLive, before any frame: the main window\'s close then ends the page; mocap.stopLive ends that', async () => {
  const { run, active } = liveOps();
  const closing = () => {
    const calls: string[] = [];
    const win = Object.assign(new EventEmitter(), { hide: () => calls.push('hide'), destroy: () => calls.push('destroy'), isDestroyed: () => false });
    // The main window's guard as src/main/index.ts builds it, with the app not quitting and not fullscreen.
    hideOnClose(win as unknown as BrowserWindow, () => active.at(-1) === true);
    let prevented = false;
    win.emit('close', { preventDefault: () => { prevented = true; } });
    if (!prevented) win.destroy();
    win.emit('closed');
    return calls;
  };
  const started = await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
  assert.deepEqual(closing(), ['destroy'], 'a page asking for the screen capture is not left running hidden');
  assert.deepEqual(started, { ok: true, value: { ok: true, streamId: 'live-1' } });
  await run('mocap.stopLive', [{ streamId: 'live-1' }]);
  assert.deepEqual(closing(), ['hide']);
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
  assert.deepEqual(poses, [{ active: false }, pose]);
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
      assert.deepEqual(poses, [pose]);
      await run('mocap.stopLive', [{ streamId: 'live-1' }]);
    }
  }
});

test('a live follow agentd sends nothing on for the agentd client\'s idle timeout ends as timed out; each message starts that time again; the first may take agentd\'s whole service start', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { run, sockets, active } = liveOps();
    await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
    const first = run('mocap.pushFrame', [{ streamId: 'live-1' }]);
    sockets[0].open();
    await turn();
    mock.timers.tick(FOLLOW_IDLE_MS - 1);
    sockets[0].say({ detected_person: true });
    assert.equal((await first).value.ok, true);
    const second = run('mocap.pushFrame', [{ streamId: 'live-1' }]);
    mock.timers.tick(FOLLOW_IDLE_MS - 1);
    assert.equal(sockets[0].readyState, WebSocket.OPEN, 'a message came within the time');
    mock.timers.tick(1);
    assert.deepEqual((await second).value, { ok: false, streamId: 'live-1', reason: 'timeout' });
    assert.deepEqual([sockets[0].readyState, active], [WebSocket.CLOSED, [true, false]]);
    // Before the first message agentd may be starting the service and loading its models: only past that does it end.
    await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-2' }]);
    const never = run('mocap.pushFrame', [{ streamId: 'live-2' }]);
    sockets[1].open();
    await turn();
    mock.timers.tick(FOLLOW_IDLE_MS + 1_000);
    assert.equal(sockets[1].readyState, WebSocket.OPEN, 'a first answer may come later than the idle timeout');
    mock.timers.tick(FOLLOW_FIRST_MS - FOLLOW_IDLE_MS - 1_001);
    assert.equal(sockets[1].readyState, WebSocket.OPEN);
    mock.timers.tick(1);
    assert.deepEqual((await never).value, { ok: false, streamId: 'live-2', reason: 'timeout' });
    // A stream that never opens ends the same way.
    await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-3' }]);
    const closed = run('mocap.pushFrame', [{ streamId: 'live-3' }]);
    await turn();
    mock.timers.tick(FOLLOW_FIRST_MS);
    assert.deepEqual((await closed).value, { ok: false, streamId: 'live-3', reason: 'timeout' });
  } finally { mock.timers.reset(); }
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
