// `voice.importPack` against a fake picker and a fake agentd whose `POST /voice/packs` answers ndjson, and the client's
// line reader under it.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { flushLogs } from '../src/main/log.ts';
import { characterOps, type ImportPicker } from '../src/main/ops/character.ts';
import type { OpsContext } from '../src/main/ops/context.ts';

const PACK = '/Users/demo/Downloads/si-20261130.1.endfield-voice';
const OK = { event: 'result', ok: true, voice_id: 'si', version: '20261130.1', languages: ['ja', 'zh'], bound: { voice_id: 'si', language: 'zh' } };
const line = (o: unknown) => `${JSON.stringify(o)}\n`;

/** agentd's reply: each step is written in turn, a number waits that many ms first. */
type Step = string | number;

interface Fixture {
  dir: string;
  /** What the picker answers. */
  picks: string[];
  asked: Record<string, unknown>[];
  /** The bodies `POST /voice/packs` got, and its headers. */
  posted: unknown[];
  headers: IncomingMessage['headers'][];
  /** `character.onImport`'s events, in order. */
  pushed: { running: boolean; kind: string | null; title: string | null; stage: string | null; fraction: number }[];
  reply: { status: number; steps: Step[] };
  call(op: string, ...args: unknown[]): Promise<unknown>;
  done(): Promise<void>;
}

/** `idleTimeout`: the client's default, in seconds; `agentd: false` runs without agentd, `'gone'` with a runtime file whose
 *  agentd does not answer. */
async function fixture(o: { idleTimeout?: number; agentd?: false | 'gone' } = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'voice-pack-'));
  writeFileSync(join(dir, 'config.json'), '{}');
  const f = { dir, picks: [PACK], asked: [], posted: [], headers: [], pushed: [], reply: { status: 200, steps: [line(OK)] } } as unknown as Fixture;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      if (req.method !== 'POST' || req.url !== '/voice/packs') {
        res.writeHead(404).end();
        return;
      }
      f.posted.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      f.headers.push(req.headers);
      res.writeHead(f.reply.status, { 'Content-Type': f.reply.status === 200 ? 'application/x-ndjson' : 'application/json' });
      for (const step of f.reply.steps) {
        if (typeof step === 'number') await new Promise((r) => setTimeout(r, step));
        else res.write(step);
      }
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = o.agentd === 'gone' ? await closedPort() : (server.address() as { port: number }).port;
  writeFileSync(join(dir, 'ui-runtime.json'), JSON.stringify({ base_url: `http://127.0.0.1:${port}`, ui_token: 'token' }));
  const picker: ImportPicker = {
    files: async (options) => {
      f.asked.push({ ...options });
      return f.picks;
    },
    folder: async () => null,
    filesOrFolder: async () => [],
    saveAs: async () => null,
  };
  const ctx: OpsContext = {
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null },
    agentd: o.agentd === false ? null : new AgentdClient(join(dir, 'ui-runtime.json'), o.idleTimeout), store: null, diag: null,
    avatar: null, switcher: null, supervisor: null, library: null, confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} }, clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, pickPackage: async () => null, saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
  };
  const ops = new Map(Object.entries(characterOps(ctx, picker)));
  const page = new PageSession((_id, stream, kind, payload) => {
    if (stream === 'character.onImport' && kind === 'event') f.pushed.push(JSON.parse(payload!.data));
  });
  const sender = { mainFrame: true, origin: ORIGIN };
  assert.deepEqual(await handle('main', sender, { op: 'character.onImport', args: [1] }, ops, page), { ok: true, value: null });
  f.call = async (op, ...args) => {
    const reply = await handle('main', sender, { op, args }, ops, page);
    return reply.ok ? reply.value : { error: reply.error };
  };
  f.done = async () => {
    page.end();
    server.closeAllConnections();
    server.close();
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  };
  return f;
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as { port: number };
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

test('voice.importPack: the picked pack and the character go to POST /voice/packs, its progress shows rising, then the pack', async () => {
  const f = await fixture();
  try {
    f.reply.steps = [
      line({ event: 'progress', stage: 'upload', fraction: 0.2 }),
      // One line split over two writes.
      '{"event":"progress","stage":"upl', 'oad","fraction":1}\n',
      line({ event: 'progress', stage: 'install', fraction: 0 }),
      line({ event: 'progress', stage: 'install', fraction: 0.5 }),
      line({ event: 'progress', stage: 'upload', fraction: 0.4 }),
      line(OK),
    ];
    assert.deepEqual(await f.call('voice.importPack', { character: 'si' }),
      { ok: true, voiceId: 'si', version: '20261130.1', languages: ['ja', 'zh'], bound: { voiceId: 'si', language: 'zh' } });
    assert.deepEqual(f.asked, [{ title: '导入声线包', message: '选择 .endfield-voice 声线包', extensions: ['endfield-voice'], multiple: false }]);
    assert.deepEqual(f.posted, [{ path: PACK, character: 'si' }]);
    assert.equal(f.headers[0]!.authorization, 'Bearer token');
    assert.equal(f.headers[0]!['content-type'], 'application/json');
    assert.deepEqual(f.pushed.map((p) => [p.kind, p.title, p.stage, Math.round(p.fraction * 100)]), [
      ['voice', 'si-20261130.1', null, 0],
      ['voice', 'si-20261130.1', 'upload', 18],
      ['voice', 'si-20261130.1', 'upload', 90],
      ['voice', 'si-20261130.1', 'install', 90],
      ['voice', 'si-20261130.1', 'install', 95],
      // The late upload line does not take the bar back.
      ['voice', 'si-20261130.1', 'upload', 95],
      ['voice', 'si-20261130.1', 'reload', 100],
      [null, null, null, 0],
    ]);
  } finally {
    await f.done();
  }
});

test('voice.importPack: a failed result line gives its error and detail; a refused request agentd\'s error code', async () => {
  const f = await fixture();
  try {
    f.reply.steps = [line({ event: 'progress', stage: 'upload', fraction: 1 }),
      line({ event: 'result', ok: false, error: 'base_mismatch', detail: 'gsv-v5-pretrained/s2Gv5turbo.pth' })];
    assert.deepEqual(await f.call('voice.importPack', { character: 'si' }),
      { ok: false, reason: 'base_mismatch', detail: 'gsv-v5-pretrained/s2Gv5turbo.pth' });
    assert.equal(f.pushed.at(-1)!.running, false);
    assert.ok(!f.pushed.some((p) => p.stage === 'reload'));
    f.reply.steps = [line({ event: 'result', ok: false, error: 'disk_full', detail: null })];
    assert.deepEqual(await f.call('voice.importPack', { character: 'si' }), { ok: false, reason: 'disk_full' });
    f.reply = { status: 503, steps: [JSON.stringify({ error: 'no_tts' })] };
    assert.deepEqual(await f.call('voice.importPack', { character: 'si' }), { ok: false, reason: 'no_tts' });
    f.reply = { status: 400, steps: [JSON.stringify({ error: 'invalid_pack', detail: 'voice.json: missing' })] };
    assert.deepEqual(await f.call('voice.importPack', { character: 'si' }), { ok: false, reason: 'invalid_pack', detail: 'voice.json: missing' });
    f.reply = { status: 200, steps: [line({ event: 'progress', stage: 'upload', fraction: 1 })] };
    assert.deepEqual(await f.call('voice.importPack', { character: 'si' }),
      { ok: false, reason: 'internal_error', detail: 'agentd ended the reply without a result line' });
  } finally {
    await f.done();
  }
});

test('voice.importPack: a cancelled panel is cancelled and sends nothing; a bad argument is refused', async () => {
  const f = await fixture();
  try {
    f.picks = [];
    assert.deepEqual(await f.call('voice.importPack', { character: 'si' }), { ok: false, reason: 'cancelled' });
    assert.deepEqual(f.posted, []);
    assert.deepEqual(f.pushed, []);
    assert.deepEqual(await f.call('voice.importPack', { character: '' }), { error: { code: 'bad_args', detail: 'voice.importPack' } });
    assert.deepEqual(await f.call('voice.importPack'), { error: { code: 'bad_args', detail: 'voice.importPack' } });
  } finally {
    await f.done();
  }
});

test('voice.importPack: without agentd it is offline before the panel; an agentd that does not answer is offline too', async () => {
  const none = await fixture({ agentd: false });
  try {
    assert.deepEqual(await none.call('voice.importPack', { character: 'si' }), { ok: false, reason: 'offline' });
    assert.deepEqual(none.asked, []);
  } finally {
    await none.done();
  }
  const gone = await fixture({ agentd: 'gone' });
  try {
    assert.deepEqual(await gone.call('voice.importPack', { character: 'si' }), { ok: false, reason: 'offline' });
    assert.equal(gone.pushed.at(-1)!.running, false);
  } finally {
    await gone.done();
  }
});

test('voice.importPack waits out a pause longer than the client\'s idle timeout; ndjson takes its own timeout', async () => {
  const f = await fixture({ idleTimeout: 0.2 });
  try {
    f.reply.steps = [line({ event: 'progress', stage: 'upload', fraction: 1 }), 600, line(OK)];
    assert.deepEqual(await f.call('voice.importPack', { character: 'si' }),
      { ok: true, voiceId: 'si', version: '20261130.1', languages: ['ja', 'zh'], bound: { voiceId: 'si', language: 'zh' } });
    const client = new AgentdClient(join(f.dir, 'ui-runtime.json'), 5);
    const lines: unknown[] = [];
    await assert.rejects(client.ndjson('/voice/packs', { path: PACK, character: 'si' }, (l) => lines.push(l), 0.2), /timed out after 0.2 s/);
    assert.deepEqual(lines, [{ event: 'progress', stage: 'upload', fraction: 1 }]);
  } finally {
    await f.done();
  }
});
