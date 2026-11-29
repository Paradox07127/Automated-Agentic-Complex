// The character page's 表情 and 生成试播: the expression and the generated clip the controller loads, `avatar.preview.facial`
// and `avatar.preview.playGenerated`, `character.expressions` read from the package and `motion.tryGenerate` over agentd.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import { PushSource } from '../src/common/push.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { characterOps, packageExpressions } from '../src/main/ops/character.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { generatedClipDir, type PreviewHost, previewOps } from '../src/main/ops/preview.ts';
import { type GeneratedFiles, PreviewController, type PreviewLoad, type PreviewView } from '../src/main/preview/controller.ts';
import type { MotionLibrary } from '../src/main/preview/library.ts';

class FakeView implements PreviewView {
  loads: PreviewLoad[] = [];
  readonly progress = new PushSource('progress');
  readonly position = new PushSource('position');
  place(): void {}
  async load(s: PreviewLoad): Promise<boolean> { this.loads.push(s); return true; }
  async sequence(): Promise<void> {}
  view(): void {}
  hide(): void {}
  control(): void {}
}

const library: MotionLibrary = { bundle: '/b.json', sha256: 'f'.repeat(64), character: 'si',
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
  const unshown = new PreviewController({ view: new FakeView(), avatar: () => ({ character: 'si', appearance: null }), library: async () => library });
  assert.equal(await unshown.playGenerated(files), false, 'nothing is shown yet');
  await c.show(rect, 'wave', true, 1, true);
  assert.equal(await c.playGenerated(files), true);
  await c.playGenerated(files);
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

const sender = { mainFrame: true, origin: ORIGIN };
let dir: string, server: Server;
/** agentd's answers by `METHOD /path`. */
const answers = new Map<string, { status: number; body: Buffer | object }>();
const asked: { path: string; body: string }[] = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'expressions-'));
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      asked.push({ path: `${req.method} ${req.url}`, body: Buffer.concat(chunks).toString('utf8') });
      const answer = req.url === '/state' ? { status: 200, body: { character: 'si' } }
        : answers.get(`${req.method} ${req.url}`) ?? { status: 404, body: { error: 'not_found' } };
      res.writeHead(answer.status, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.isBuffer(answer.body) ? answer.body : JSON.stringify(answer.body));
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

const context = (preview: PreviewHost | null = null) => ({
  agentd: new AgentdClient(join(dir, 'agentd', 'ui-runtime.json')), config: { supportDir: dir }, preview, switcher: null,
  library: { catalog: join(dir, 'library', 'current.json') },
}) as unknown as OpsContext;
const call = (ctx: OpsContext, op: string, args: unknown[]) =>
  handle('main', sender, { op, args }, new Map(Object.entries({ ...previewOps(ctx), ...characterOps(ctx) })));

test('avatar.preview.playGenerated writes the clip agentd has into the one generated folder and plays those files', async () => {
  const played: GeneratedFiles[] = [];
  const host = { playGenerated: async (f: GeneratedFiles) => { played.push(f); return true; } } as unknown as PreviewHost;
  const ctx = context(host);
  for (const [id, meta, keys] of [['gm-0123456789abcdef', '{"length":2}', 'KEYS1'], ['gm-fedcba9876543210', '{"length":3}', 'KEYS22']]) {
    answers.set(`GET /motions/${id}/meta`, { status: 200, body: Buffer.from(meta!) });
    answers.set(`GET /motions/${id}/keys`, { status: 200, body: Buffer.from(keys!) });
    assert.deepEqual(await call(ctx, 'avatar.preview.playGenerated', [id]), { ok: true, value: true });
    assert.equal(readFileSync(join(generatedClipDir(dir), 'meta.json'), 'utf8'), meta);
    assert.equal(readFileSync(join(generatedClipDir(dir), 'keys.bin'), 'utf8'), keys);
  }
  const files = { meta: join(generatedClipDir(dir), 'meta.json'), keys: join(generatedClipDir(dir), 'keys.bin') };
  assert.deepEqual(played, [files, files]);
  const gone = await call(ctx, 'avatar.preview.playGenerated', ['gm-1111111111111111']) as { ok: boolean; error?: { code: string } };
  assert.equal(gone.error?.code, 'failed');
  for (const bad of ['gm-123', 'x', null, 3, '../gm-0123456789abcdef']) {
    const r = await call(ctx, 'avatar.preview.playGenerated', [bad]) as { ok: boolean; error?: { code: string } };
    assert.equal(r.error?.code, 'invalid_args', JSON.stringify(bad));
  }
  assert.equal(played.length, 2);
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
  assert.deepEqual(await tryWith(200, { id: 'gm-0123456789abcdef', meta_sha256: 'a', keys_sha256: 'b', rig_sha256: 'c', length_s: 4 }),
    { ok: true, id: 'gm-0123456789abcdef', seconds: 4 });
  assert.deepEqual(JSON.parse(asked.at(-1)!.body), { prompt: '挥挥手' });
  assert.deepEqual(await tryWith(409, { error: 'no_service' }), { ok: false, reason: 'no_service' });
  assert.deepEqual(await tryWith(400, { error: 'invalid_motion_try' }), { ok: false, reason: 'invalid' });
  assert.deepEqual(await tryWith(502, { error: 'retarget_failed' }), { ok: false, reason: 'retarget_failed' });
  assert.deepEqual(await tryWith(200, {}, '字'.repeat(300)), { ok: false, reason: 'HTTP 200' });
  const sent = asked.length;
  assert.deepEqual(await tryWith(200, {}, '字'.repeat(301)), { ok: false, reason: 'invalid' });
  assert.equal(asked.length, sent, 'a prompt over 300 characters is not sent');
});

const sha = (data: string) => createHash('sha256').update(data).digest('hex');

test('character.expressions lists the current package\'s adaptable emotion poses; a package without them has none', async () => {
  const write = (path: string, value: unknown) => {
    mkdirSync(dirname(join(dir, 'library', path)), { recursive: true });
    const text = JSON.stringify(value);
    writeFileSync(join(dir, 'library', path), text);
    return { file: path.split('/').at(-1)!, sha256: sha(text), byte_count: Buffer.byteLength(text) };
  };
  const pkg = 'packages/si/1';
  const poses = write(`${pkg}/runtime/animation/expression-availability.json`, { schema: 'endfield-original-expression-availability/v1',
    poses: [{ name: 'data_facialmorph_emotion_happym', adaptable: true }, { name: 'data_facialmorph_emotion_normala', adaptable: false },
      { name: 'data_facialmorph_pose_phonemes_a', adaptable: true }, { name: 'data_facialmorph_emotion_sads', adaptable: true }, { adaptable: true }] });
  const pack = write(`${pkg}/runtime/presentation.json`, { animation: { data: [poses] } });
  const bundle = write(`${pkg}/runtime/bundle.json`, { characters: [{ id: 'si', presentation: { ...pack, file: 'presentation.json' } }] });
  write(`${pkg}/character.json`, { id: 'si', components: { render: { native_bundle: { ...bundle, file: 'runtime/bundle.json' } } } });
  write('text/character.json', { id: 'text' });
  write('current.json', { schema: 'endfield-character-library/v1', characters: [{ id: 'si', definition: { file: `${pkg}/character.json` } },
    { id: 'text', definition: { file: 'text/character.json' } }] });
  assert.deepEqual(await call(context(), 'character.expressions', []),
    { ok: true, value: [{ id: 'data_facialmorph_emotion_happym', name: 'happym' }, { id: 'data_facialmorph_emotion_sads', name: 'sads' }] });
  const catalog = join(dir, 'library', 'current.json');
  assert.deepEqual(packageExpressions(catalog, 'text'), []);
  assert.deepEqual(packageExpressions(catalog, 'nobody'), []);
  write(`${pkg}/runtime/presentation.json`, { animation: { data: [] } });
  assert.deepEqual(packageExpressions(catalog, 'si'), []);
});
