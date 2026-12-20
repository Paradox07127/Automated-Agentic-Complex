// The character page's 表情 and 生成试播: the expression and the generated clip the controller loads, `avatar.preview.facial`
// and `avatar.preview.playGenerated` and `motion.tryGenerate` over agentd.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { PushSource } from '../src/common/push.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { hideOnClose } from '../src/main/main-window.ts';
import { characterOps } from '../src/main/ops/character.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { generatedClipDir, type PreviewHost, previewOps } from '../src/main/ops/preview.ts';
import { type GeneratedFiles, PreviewController, type PreviewView } from '../src/main/preview/controller.ts';
import type { MotionLibrary } from '../src/main/preview/library.ts';
import type { PreviewSelection } from '../src/main/preview/session.ts';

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
  const host = { playGenerated: async (fetch: () => Promise<GeneratedFiles>) => { played.push(await fetch()); return true; } } as unknown as PreviewHost;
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

test('mocap.captureVideo sends picked video handle to POST /mocap/capture and playGenerated reads mc-* clips', async () => {
  const played: GeneratedFiles[] = [];
  const host = { playGenerated: async (fetch: () => Promise<GeneratedFiles>) => { played.push(await fetch()); return true; } } as unknown as PreviewHost;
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

test('mocap live streaming lists sources, pushes frames to agentd + C3 live_pose, and stops cleanly', async () => {
  const sentPoses: Record<string, unknown>[] = [];
  const activeEvents: boolean[] = [];
  const ctx: OpsContext = {
    ...context(),
    mocapLive: { start: async () => {}, stop: () => {}, frame: async () => ({ data: 'AAAA', dt: .04 }),
      listSources: async () => [{ id: 'window:42:0', name: 'Browser Video', kind: 'window', thumbnailDataUrl: 'data:image/png;base64,AA==' }],
      sendLivePose: (pose) => { sentPoses.push(pose as unknown as Record<string, unknown>); return true; },
      setActive: (active) => { activeEvents.push(active); },
    },
  };
  assert.deepEqual(await call(ctx, 'mocap.listSources', []), {
    ok: true,
    value: [{ id: 'window:42:0', name: 'Browser Video', kind: 'window', thumbnailDataUrl: 'data:image/png;base64,AA==' }],
  });
  const livePose = { active: true, hips_node: 5, hips_pos: [0, 0.9, 0], bones: [[5, 0, 0, 0, 1]], face: [['eye_open_l', 0.2]] };
  answers.set('POST /mocap/live/frame', {
    status: 200,
    body: {
      ok: true,
      detected_person: true,
      detected_face: true,
      has_hands: false,
      engine: 'instant',
      timing_ms: { analyze: 28.4, retarget: 1.9, total: 30.8 },
      pose: livePose,
    },
  });
  answers.set('POST /mocap/live/stop', { status: 200, body: { ok: true, pose: { active: false } } });
  await call(ctx, 'mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
  const push = await call(ctx, 'mocap.pushFrame', [{
    streamId: 'live-1',
    includeHands: true,
    includeFace: true,
    animeStyle: true,
  }]);
  assert.deepEqual(JSON.parse(asked.findLast((a) => a.path === 'POST /mocap/live/frame')!.body), {
    jpeg_b64: 'AAAA',
    stream_id: 'live-1',
    dt: 0.04,
    include_hands: true,
    include_face: true,
    anime_style: true,
  });
  assert.deepEqual(push, {
    ok: true,
    value: {
      ok: true,
      streamId: 'live-1',
      preview: 'AAAA', dt: .04,
      detected: true,
      detectedFace: true,
      hasHands: false,
      hasFace: true,
      faceControls: 1,
      delivered: true,
      timingMs: { analyze: 28.4, retarget: 1.9, total: 30.8 },
    },
  });
  assert.deepEqual(sentPoses.at(-1), livePose);
  assert.deepEqual(activeEvents, [true]);

  const stopped = await call(ctx, 'mocap.stopLive', [{ streamId: 'live-1' }]);
  assert.deepEqual(stopped, { ok: true, value: { ok: true, streamId: 'live-1' } });
  assert.deepEqual(sentPoses.at(-1), { active: false });
  assert.deepEqual(activeEvents, [true, false]);
});

test('a live follow counts from mocap.startLive, before any frame: the main window\'s close then ends the page; mocap.stopLive ends that', async () => {
  let active = false;
  const ctx: OpsContext = { ...context(), mocapLive: { start: async () => {}, stop: () => {}, frame: async () => ({ data: 'AAAA', dt: .04 }), listSources: async () => [], sendLivePose: () => true,
    setActive: (on) => { active = on; } } };
  answers.set('POST /mocap/live/stop', { status: 200, body: { ok: true } });
  const closing = () => {
    const calls: string[] = [];
    const win = Object.assign(new EventEmitter(), { hide: () => calls.push('hide'), destroy: () => calls.push('destroy'), isDestroyed: () => false });
    // The main window's guard as src/main/index.ts builds it, with the app not quitting and not fullscreen.
    hideOnClose(win as unknown as BrowserWindow, () => active);
    let prevented = false;
    win.emit('close', { preventDefault: () => { prevented = true; } });
    if (!prevented) win.destroy();
    win.emit('closed');
    return calls;
  };
  const started = await call(ctx, 'mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-1' }]);
  assert.deepEqual(closing(), ['destroy'], 'a page asking for the screen capture is not left running hidden');
  assert.deepEqual(started, { ok: true, value: { ok: true, streamId: 'live-1' } });
  await call(ctx, 'mocap.stopLive', [{ streamId: 'live-1' }]);
  assert.deepEqual(closing(), ['hide']);
});

test('a frame agentd answers after mocap.stopLive does not reach her; the next session\'s frames do', async () => {
  const sentPoses: unknown[] = [];
  const ctx: OpsContext = { ...context(), mocapLive: { start: async () => {}, stop: () => {}, frame: async () => ({ data: 'AAAA', dt: .04 }), listSources: async () => [], sendLivePose: (pose) => { sentPoses.push(pose); return true; },
    setActive: () => {} } };
  const ops = new Map(Object.entries({ ...previewOps(ctx), ...characterOps(ctx) })), page = new PageSession(() => {});
  const run = (op: string, args: unknown[]) => handle('main', sender, { op, args }, ops, page) as Promise<{ value: { delivered?: boolean } }>;
  const pose = { active: true, hips_node: 5, hips_pos: [0, 0.9, 0], bones: [] };
  answers.set('POST /mocap/live/frame', { status: 200, body: { detected_person: true, pose } });
  answers.set('POST /mocap/live/stop', { status: 200, body: { ok: true } });
  let stopping: Promise<unknown> = Promise.resolve();
  onAsk = (path) => { if (path === 'POST /mocap/live/frame') stopping = run('mocap.stopLive', [{ streamId: 'live-1' }]); };
  try {
    const late = await run('mocap.pushFrame', [{ streamId: 'live-1' }]);
    await stopping;
    assert.equal(late.value.delivered, false);
    assert.deepEqual(sentPoses, [{ active: false }]);
  } finally {
    onAsk = null;
  }
  const next = await run('mocap.pushFrame', [{ streamId: 'live-1' }]);
  assert.equal(next.value.delivered, true);
  assert.deepEqual(sentPoses, [{ active: false }, pose]);
  await run('mocap.startLive', [{ sourceId: 'window:42:0', streamId: 'live-2' }]);
  await run('mocap.stopLive', [{ streamId: 'live-1' }]);
  assert.deepEqual(sentPoses, [{ active: false }, pose]);
});
