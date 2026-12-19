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
  const c = new PreviewController({ view, avatar: () => ({ character, appearance: null }), library: async () => library });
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

test('a generated clip loads in place of the action with its files and a new take each time, until the page shows another action', async () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  const files: GeneratedFiles = { meta: '/tmp/g/meta.json', keys: '/tmp/g/keys.bin' };
  const fetch = async () => files;
  const unshown = new PreviewController({ view: new FakeView(), avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  assert.equal(await unshown.playGenerated(fetch), false, 'nothing is shown yet');
  await c.show(rect, 'wave', true, 1, true);
  assert.equal(await c.playGenerated(fetch), true);
  await c.playGenerated(fetch);
  // A resize of the same show keeps it.
  await c.show({ ...rect, w: 320 }, 'wave', true, 1, true);
  await c.show({ ...rect, w: 320 }, 'wave', true, 2, true);
  assert.deepEqual(view.loads.map((s) => [s.clip, s.loop, s.stage, s.generated]), [
    ['A_wave', true, true, undefined],
    [null, false, undefined, { ...files, take: 1 }],
    [null, false, undefined, { ...files, take: 2 }],
    [null, false, undefined, { ...files, take: 2 }],
    ['A_wave', true, true, undefined],
  ]);
});

test('a hide keeps the page\'s selection: another action shown after it plays without the generated clip, the same one keeps it', async () => {
  const view = new FakeView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  const files: GeneratedFiles = { meta: '/tmp/g/meta.json', keys: '/tmp/g/keys.bin' };
  await c.show(rect, 'wave', false, 1);
  await c.playGenerated(async () => files);
  c.hide();
  await c.show(rect, 'wave', false, 1);
  c.hide();
  let fetched = false;
  assert.equal(await c.playGenerated(async () => { fetched = true; return files; }), false, 'nothing is shown after a hide');
  assert.equal(fetched, false);
  await c.show(rect, null, true, 2);
  assert.deepEqual(view.loads.map((s) => [s.clip, s.loop, s.generated?.take]), [['A_wave', false, undefined], [null, false, 1],
    [null, false, 1], [null, false, undefined]]);
});

test('a generated clip fetched while her character or the page\'s action changed is not played', async () => {
  const view = new FakeView();
  let character = 'si';
  const c = new PreviewController({ view, avatar: () => ({ character, appearance: null }), library: async () => library });
  const files: GeneratedFiles = { meta: '/tmp/g/meta.json', keys: '/tmp/g/keys.bin' };
  let release = () => {};
  const slow = () => new Promise<GeneratedFiles>((resolve) => { release = () => resolve(files); });
  await c.show(rect, 'wave', false, 1);
  const switched = c.playGenerated(slow);
  character = 'aster';
  release();
  assert.equal(await switched, false);
  character = 'si';
  const moved = c.playGenerated(slow);
  await c.show(rect, null, false, 2);
  release();
  assert.equal(await moved, false);
  assert.ok(view.loads.every((s) => s.generated === undefined), JSON.stringify(view.loads));
});

/** A view whose load waits for `drawn`; a newer load rejects the one before, as PreviewSession does. */
class SlowView extends FakeView {
  private waiting: { resolve(on: boolean): void; reject(e: Error): void } | null = null;
  override load(s: PreviewSelection): Promise<boolean> {
    this.loads.push(s);
    this.waiting?.reject(new Error('预览换成了新的请求'));
    return new Promise((resolve, reject) => { this.waiting = { resolve, reject }; });
  }
  drawn(): void { this.waiting?.resolve(true); }
}

test('the page\'s show that an expression or a generated clip superseded answers with the newer show\'s outcome', async () => {
  const view = new SlowView();
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  const tick = () => new Promise((r) => setImmediate(r));
  const before = c.show(rect, 'wave', false, 1);
  const expression = c.facial('A_facial_smile');
  await tick();
  view.drawn();
  assert.deepEqual([await before, await expression], [true, true], 'superseded before it loaded');
  const page = c.show(rect, 'wave', false, 1);
  await tick();
  assert.equal(view.loads.length, 2);
  const played = c.playGenerated(async () => ({ meta: '/m', keys: '/k' }));
  await tick();
  await tick();
  assert.equal(view.loads.length, 3);
  view.drawn();
  assert.deepEqual([await page, await played], [true, true], 'superseded while it loaded');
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
  const c = new PreviewController({ view, avatar: () => ({ character, appearance: null }), library: async () => library });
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

test('avatar.preview.facial takes an id or null and reaches the host', async () => {
  const picked: (string | null)[] = [];
  const host = { facial: async (id: string | null) => { picked.push(id); return true; } } as unknown as PreviewHost;
  assert.deepEqual(await call(context(host), 'avatar.preview.facial', ['A_facial_smile']), { ok: true, value: true });
  await call(context(host), 'avatar.preview.facial', [null]);
  for (const bad of ['', 3, false]) {
    const r = await call(context(host), 'avatar.preview.facial', [bad]) as { ok: boolean; error?: { code: string } };
    assert.equal(r.error?.code, 'invalid_args', String(bad));
  }
  assert.deepEqual(picked, ['A_facial_smile', null]);
});

test('motion.tryGenerate sends the prompt to POST /motions/try and maps 409 to no_service, 400 to invalid, others to their error', async () => {
  const ctx = context();
  const tryWith = async (status: number, body: object, prompt = '挥挥手') => {
    answers.set('POST /motions/try', { status, body });
    return ((await call(ctx, 'motion.tryGenerate', [prompt])) as { value: unknown }).value;
  };
  // agentd's own answer shape (agent/agentd/tests/test_motion_try.py)
  const motion = { id: 'gm-0123456789abcdef', meta_sha256: 'a', keys_sha256: 'b', rig_sha256: 'c', length_s: 4 };
  assert.deepEqual(await tryWith(200, { motion }), { ok: true, id: 'gm-0123456789abcdef', seconds: 4 });
  assert.deepEqual(JSON.parse(asked.at(-1)!.body), { prompt: '挥挥手' });
  assert.deepEqual(await tryWith(200, motion), { ok: false, reason: 'HTTP 200' });
  assert.deepEqual(await tryWith(409, { error: 'no_service' }), { ok: false, reason: 'no_service' });
  assert.deepEqual(await tryWith(409, { error: 'plugin_off', plugin: 'motion_generation' }), { ok: false, reason: 'plugin_off' });
  assert.deepEqual(await tryWith(400, { error: 'invalid_motion_try' }), { ok: false, reason: 'invalid' });
  assert.deepEqual(await tryWith(502, { error: 'retarget_failed' }), { ok: false, reason: 'retarget_failed' });
  assert.deepEqual(await tryWith(200, {}, '字'.repeat(300)), { ok: false, reason: 'HTTP 200' });
  const sent = asked.length;
  assert.deepEqual(await tryWith(200, {}, '字'.repeat(301)), { ok: false, reason: 'invalid' });
  assert.equal(asked.length, sent, 'a prompt over 300 characters is not sent');
});

test('motion.tryGenerate waits past the usual idle timeout: agentd may start the motion service first', async () => {
  const ctx = context(null, 0.2);
  answers.set('POST /motions/try', { status: 502, body: { error: 'retarget_failed' }, delayMs: 500 });
  try {
    assert.deepEqual(await call(ctx, 'motion.tryGenerate', ['挥挥手']), { ok: true, value: { ok: false, reason: 'retarget_failed' } });
    await assert.rejects(ctx.agentd!.request('POST', '/motions/try', {}), /timed out after 0.2 s/, 'other calls keep the usual one');
  } finally {
    answers.delete('POST /motions/try');
  }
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

test('mocap.captureVideo waits past the usual idle timeout: agentd answers only once the clip is made', async () => {
  const ctx = context(null, 0.2);
  const page = new PageSession(() => {});
  page.picked.set('vid-1', { path: '/tmp/dance.mp4', purpose: 'mocap_video' });
  answers.set('POST /mocap/capture', { status: 409, body: { error: 'no_service' }, delayMs: 500 });
  try {
    assert.deepEqual(await call(ctx, 'mocap.captureVideo', [{ handle: 'vid-1' }], page), { ok: true, value: { ok: false, reason: 'no_service' } });
  } finally {
    answers.delete('POST /mocap/capture');
  }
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
