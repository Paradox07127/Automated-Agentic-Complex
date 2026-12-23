// The attention sampler wired as index.ts wires it (src/main/attention/shell.ts): a fake platform helper in Node under
// HelperSupervisor answers `attention.sample`; once it has said hello and agentd runs, each beat reaches a local fake agentd's
// POST /context/attention. Nothing here samples the real system.
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appKitY } from '../src/common/attention.ts';
import { DEFAULT_PLUGINS, shellPlan } from '../src/common/plugins.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { shellAttention } from '../src/main/attention/shell.ts';
import { HelperSupervisor } from '../src/main/helper/supervisor.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { until } from './wait.ts';
import type { FakeAnswer } from './fake-helper.ts';

/** TextEdit in front of one 1440×900 display. */
const FAKE = String.raw`
const fs = require('node:fs');
const [received] = process.argv.slice(2);
const send = (m) => process.stdout.write(JSON.stringify({ v: 1, ...m }) + '\n');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let n = buffer.indexOf('\n'); n !== -1; n = buffer.indexOf('\n')) {
    const line = buffer.slice(0, n);
    buffer = buffer.slice(n + 1);
    fs.appendFileSync(received, line + '\n');
    const { id, op, params } = JSON.parse(line);
    if (op === 'hello') {
      send({ id, ok: true, result: { protocol: 1, platform: 'macos', helper_version: 'fake', os_version: 'x', arch: 'arm64', pid: process.pid,
        ops: ['hello', 'cancel', 'shutdown', 'presence.watch', 'workspace.watch', 'attention.sample', 'screens.list'],
        events: ['presence.edge', 'workspace.changed'] } });
    } else if (op === 'presence.watch' || op === 'workspace.watch') {
      send({ id, ok: true, result: { watching: params.enabled } });
    } else if (op === 'attention.sample') {
      send({ id, ok: true, result: { ts: Date.now() / 1000, idle_s: 1, locked: false, secure_input: false,
        front: { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit',
          window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title: 'notes.txt', app_name: 'TextEdit', app_id: 'com.apple.TextEdit' } },
        mouse_window: null, focus_role: null, focus_native_role: null, focus_window_role: null, focus_window_native_role: null,
        focus_window_subrole: null, camera_active: false, mic_active: false, audio_clients: [], input_counters: null, input_idles: null,
        video_pids: [], front_gpu_busy: null, capture_indicator: false, screen_mode: 'windowed' } });
    } else if (op === 'screens.list') {
      send({ id, ok: true, result: { screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 1440, height: 900 },
        visible: { x: 0, y: 25, width: 1440, height: 875 }, scale: 2, primary: true }] } });
    } else if (op === 'shutdown') {
      send({ id, ok: true, result: {} });
      process.exit(0);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

/** agentd's `/user/coarse` answer the fake agentd gives. */
const ANSWER = { presence: 'present', stage: 'quiet', doing: 'idle', absence: null, revision: 4, typing: true, paused: false };
/** The plan with screen awareness on: the beats go to agentd. */
const AWARE = shellPlan({ ...DEFAULT_PLUGINS, screen_awareness: true });

test('the helper says hello and agentd runs: beats POST /context/attention and /user/coarse, with the saved sensing, the blacklist file and user_speaking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'att-'));
  const posts: Record<string, unknown>[] = [], coarse: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/context/attention') posts.push(JSON.parse(body) as Record<string, unknown>);
      if (req.method === 'POST' && req.url === '/user/coarse') coarse.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(req.url === '/user/coarse' ? JSON.stringify(ANSWER) : '{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const state = join(dir, 'agentd');
  mkdirSync(state);
  writeFileSync(join(state, 'ui-runtime.json'), JSON.stringify({ base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, ui_token: 'token' }));
  writeFileSync(join(state, 'blacklist.json'), JSON.stringify({ mode: 'deny' }));
  const script = join(dir, 'fake.cjs'), received = join(dir, 'received');
  writeFileSync(script, FAKE);
  const pauses: boolean[] = [];
  let sampler: ReturnType<typeof shellAttention> = null;
  const helper = new HelperSupervisor({ executable: process.execPath, prefix: [script, received], supportDir: join(dir, 's'),
    clientVersion: 'test', onStatus: (s) => sampler?.helper(s.kind === 'running'), onEvent: (e) => sampler?.event(e.event, e.data) });
  sampler = shellAttention({ argv: ['electron', '.'], helper, workspace: new WorkspaceWatch(helper), agentd: new AgentdClient(join(state, 'ui-runtime.json')),
      axWatch: new AxWatchMux(helper), media: () => true, helperY: appKitY, blacklist: new BlacklistFile(join(state, 'blacklist.json')),
    settings: () => ({ sense_input_counts: false }), plan: () => AWARE, ownPids: () => [process.pid], userSpeaking: () => true, log: () => {},
    onSystemPaused: (p) => pauses.push(p) });
  const ops = () => readFileSync(received, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { op: string; params: Record<string, unknown> });
  try {
    helper.start();
    assert.ok(await until(10, () => { try { return ops().some((m) => m.op === 'presence.watch'); } catch { return false; } }));
    sampler!.agentd(true);
    assert.ok(await until(5, () => posts.length >= 1 && coarse.length >= 1));
    assert.ok(await until(5, () => sampler!.user.stage === 'quiet'));
    assert.deepEqual(sampler!.user, ANSWER);
    assert.equal(coarse[0]!.user_speaking, true);
    assert.equal('input' in coarse[0]!, false);
    const front = posts[0]!.front as Record<string, unknown>;
    assert.equal(front.title, 'notes.txt');
    assert.equal(posts[0]!.user_speaking, true);
    assert.deepEqual(ops().filter((m) => m.op === 'attention.sample').slice(0, 2).map((m) => m.params),
      [{ include_titles: false, include_input: false, include_audio: true, signals_only: false, include_media: true },
        { include_titles: true, include_input: false, include_audio: false, signals_only: false, include_media: false }]);
    writeFileSync(join(state, 'blacklist.json'), JSON.stringify({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] }));
    const before = posts.length;
    assert.ok(await until(5, () => posts.length > before));
    assert.ok(!JSON.stringify(posts.at(-1)).includes('notes.txt'), JSON.stringify(posts.at(-1)));
    assert.deepEqual(pauses, []);
  } finally {
    sampler!.agentd(false);
    await helper.stop();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('redact_sensitive is read from the saved settings at each beat, as the sensing switches are', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'att-'));
  writeFileSync(join(dir, 'blacklist.json'), JSON.stringify({ mode: 'deny' }));
  const posts: Record<string, unknown>[] = [];
  const saved: Record<string, unknown> = { redact_sensitive: false };
  const helper = { request: async (op: string): Promise<FakeAnswer> => {
    if (op === 'attention.sample') {
      return { ok: true as const, result: { ts: Date.now() / 1000, idle_s: 1, locked: false, secure_input: false, mouse_window: null,
        front: { pid: 702, name: 'Mail', app_id: 'com.apple.mail',
          window: { window_id: 5, pid: 702, bounds: { x: 0, y: 0, width: 1, height: 1 }, title: 'From a.b@example.com' } } } };
    }
    return op === 'presence.watch' ? { ok: true as const, result: { watching: true } } : { ok: false as const, error: { code: 'unsupported', message: '' } };
  } };
  const sampler = shellAttention({ argv: ['electron', '.'], helper, workspace: new WorkspaceWatch(helper),
      axWatch: new AxWatchMux(helper), media: () => true, helperY: appKitY, blacklist: new BlacklistFile(join(dir, 'blacklist.json')), settings: () => saved, plan: () => AWARE,
    agentd: { json: async (_method, path, json) => {
      if (path === '/context/attention') posts.push(json as Record<string, unknown>);
      return { status: 200, body: path === '/user/coarse' ? ANSWER : {} };
    } },
    ownPids: () => [], userSpeaking: () => null, log: () => {}, onSystemPaused: () => {} });
  const title = () => (posts.at(-1)!.front as Record<string, unknown>).title;
  sampler!.helper(true);
  sampler!.agentd(true);
  try {
    assert.ok(await until(5, () => posts.length >= 1));
    assert.equal(title(), 'From a.b@example.com');
    saved.redact_sensitive = true;
    const before = posts.length;
    assert.ok(await until(5, () => posts.length > before));
    assert.equal(title(), 'From [已遮蔽:邮箱]');
  } finally {
    sampler!.agentd(false);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a blacklist saved before the watcher reports it already applies, and an unchanged file is not read again', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'attention-blacklist-'));
  const path = join(dir, 'blacklist.json');
  const file = new BlacklistFile(path).watch();
  try {
    writeFileSync(path, JSON.stringify({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] }));
    assert.equal(file.rules().bundles.has('com.apple.TextEdit'), true);
    // No turn of the event loop between the save and the next read: the watcher has said nothing yet.
    writeFileSync(path, JSON.stringify({ mode: 'deny', bundle_ids: ['com.apple.TextEdit', 'com.apple.Notes'] }));
    assert.equal(file.rules().bundles.has('com.apple.Notes'), true, 'the window added to the list is held back');
    assert.equal(file.rules().bundles.has('com.apple.TextEdit'), true);
    const read = t.mock.method(fs, 'readFileSync');
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 1000; i++) assert.equal(file.rules().bundles.has('com.apple.Notes'), true);
      assert.equal(read.mock.calls.filter(c => c.arguments[0] === path).length, 0, 'the unchanged file is not read again');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  } finally {
    file.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
