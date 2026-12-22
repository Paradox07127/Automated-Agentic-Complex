// 按住说话 wired as index.ts wires it, end to end: a fake platform helper in Node under HelperSupervisor sends ptt.down,
// a partial and ptt.up; the transcript reaches a local fake agentd's POST /say and the hints follow. No microphone,
// hot key or permission prompt is touched.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AttentionSample } from '../src/common/attention.ts';
import { PushToTalk, type VoiceHint, voiceFrontWindow } from '../src/common/push-to-talk.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { HelperSupervisor } from '../src/main/helper/supervisor.ts';
import { until } from './wait.ts';


/** A helper with every grant whose user holds the key 0.4 s once it is registered and says 明天 下午三点 meanwhile;
 *  its hello.ops are the JSON array of its second argument when there is one. */
const FAKE = String.raw`
const fs = require('node:fs');
const [received, advertised] = process.argv.slice(2);
const send = (m) => process.stdout.write(JSON.stringify({ v: 1, ...m }) + '\n');
let seq = 0;
const event = (name, data) => send({ event: name, seq: ++seq, data });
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
        ops: advertised ? JSON.parse(advertised)
          : ['hello', 'cancel', 'shutdown', 'ptt.register', 'ptt.unregister', 'permissions.status', 'speech.model', 'speech.fetch',
            'mic.start', 'mic.stop'],
        events: ['ptt.down', 'ptt.up', 'mic.level', 'speech.partial'] } });
    } else if (op === 'ptt.register') {
      send({ id, ok: true, result: { registered: true } });
      setTimeout(() => event('ptt.down', {}), 50);
    } else if (op === 'permissions.status') {
      send({ id, ok: true, result: { accessibility: 'granted', screenRecording: 'granted', microphone: 'granted', automation: 'granted',
        inputMonitoring: 'granted' } });
    } else if (op === 'speech.model') {
      send({ id, ok: true, result: { state: 'ready', bytes: null, source: 'apple' } });
    } else if (op === 'mic.start') {
      send({ id, ok: true, result: { session: params.session, locale: params.locale, sample_rate: 48000, device: null } });
      event('mic.level', { session: params.session, rms: 0.05 });
      event('speech.partial', { session: params.session, text: '明天 下午' });
      setTimeout(() => event('ptt.up', {}), 400);
    } else if (op === 'mic.stop') {
      send({ id, ok: true, result: { session: params.session, text: '明天 下午三点', duration_ms: 400 } });
    } else if (op === 'ptt.unregister') {
      send({ id, ok: true, result: { unregistered: true } });
    } else if (op === 'shutdown') {
      send({ id, ok: true, result: {} });
      process.exit(0);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

test('ptt.down → barge-in, mic.start, the partial hint, ptt.up → mic.stop → POST /say with the text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptt-'));
  const said: unknown[] = [], cancels: unknown[] = [], prewarms: unknown[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
    req.on('end', () => {
      assert.equal(req.headers.authorization, 'Bearer token');
      if (req.url === '/turn/cancel') cancels.push(JSON.parse(body));
      if (req.url === '/chat/prewarm') prewarms.push(JSON.parse(body));
      if (req.url === '/say') said.push(JSON.parse(body));
      const answer = req.url === '/turn/cancel' ? { generation: 3 }
        : req.url === '/chat/prewarm' ? { ready: true }
        : { line_id: 'l1', trace_id: 't1', generation: 3 };
      res.writeHead(req.url === '/chat/prewarm' ? 200 : 202, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  mkdirSync(join(dir, 'agentd'));
  const runtime = join(dir, 'agentd', 'ui-runtime.json');
  writeFileSync(runtime, JSON.stringify({ base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, ui_token: 'token' }));
  const script = join(dir, 'fake.cjs'), received = join(dir, 'received');
  writeFileSync(script, FAKE);
  const client = new AgentdClient(runtime), stops: (number | undefined)[] = [], logs: string[] = [];
  const hints: (VoiceHint | null)[] = [];
  let ptt: PushToTalk | null = null;
  const helper = new HelperSupervisor({ executable: process.execPath, prefix: [script, received], supportDir: join(dir, 's'),
    clientVersion: 'test', onStatus: (s) => ptt?.helper(s.kind === 'running'), onEvent: (e) => ptt?.event(e.event, e.data) });
  ptt = new PushToTalk('control+option+space', {
    helper, agentd: async (method, path, json) => {
      const r = await client.request(method, path, json);
      return { status: r.status, body: r.body.toString('utf8') };
    },
    stopSpeech: (g) => stops.push(g), onHint: (h) => hints.push(h), locale: async () => 'zh-CN',
    now: Date.now, after: (ms, fn) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    log: (line) => logs.push(line),
    platform: 'mac',
    savedHotkey: () => 'control+option+space',
  });
  try {
    ptt.agentd(true);
    helper.start();
    assert.ok(await until(10, () => said.length === 1), `${logs.join('\n')}\n${JSON.stringify(hints)}`);
    const ops = readFileSync(received, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { op: string }).op);
    assert.deepEqual(ops, ['hello', 'ptt.register', 'permissions.status', 'speech.model', 'mic.start', 'mic.stop']);
    assert.deepEqual(cancels, [{ reason: 'barge_in' }]);
    assert.deepEqual(prewarms, [{}]);
    assert.deepEqual(stops, [undefined, 3]);
    const sent = said[0] as { text: string; source: string; voice_timing: Record<string, number> };
    assert.equal(sent.text, '明天下午三点');
    assert.equal(sent.source, 'voice');
    const { pressed_ms: pressed, released_ms: released, final_ms: final } = sent.voice_timing;
    assert.ok(pressed! <= released! && released! <= final! && released! - pressed! >= 300, JSON.stringify(sent.voice_timing));
    assert.ok(await until(5, () => hints.at(-1)?.kind === 'sent'));
    assert.equal((hints.at(-1) as { text: string }).text, '明天下午三点');
    assert.ok(hints.some((h) => h?.kind === 'listening' && h.text === '明天 下午'), JSON.stringify(hints));
    assert.ok(await until(5, () => hints.at(-1) === null), 'the hint goes after 1.5 s');
  } finally {
    await helper.stop();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the window a press sends is the last beat\'s front window; none while 屏幕识读 is off or it is her own', async () => {
  const front = { app: 'Mail', bundleId: 'com.apple.mail', pid: 702, windowId: 640, title: '收件箱', urlHost: null };
  const beat = (f: AttentionSample['front']): AttentionSample => ({
    ts: 0, front: f, frontIncognito: false, mouse: null, idleSeconds: 0, locked: false, asleep: false, focusRole: null,
    secureInput: false, fullscreen: false, cameraActive: null, micActive: null, userSpeaking: null, focusWindow: null, input: null,
    frontAudioOut: null, frontVideo: null, frontGpu: null, screenCaptured: null, screenMode: null, edge: null, frontBounds: null });
  const reads: number[] = [];
  const now = async () => { reads.push(1); return { pid: 9, windowId: 3 }; };
  assert.deepEqual(await voiceFrontWindow(true, true, beat(front), [1], now), { windowId: 640, pid: 702 });
  assert.equal(await voiceFrontWindow(false, true, beat(front), [1], now), null, '屏幕识读 off');
  assert.equal(await voiceFrontWindow(false, false, beat(front), [1], now), null, '屏幕识读 off, intake paused');
  assert.equal(await voiceFrontWindow(true, true, beat(front), [1, 702], now), null, 'her own window');
  assert.equal(await voiceFrontWindow(true, true, null, [1], now), null, 'no beat');
  assert.equal(await voiceFrontWindow(true, true, beat(null), [1], now), null, 'no front window');
  assert.equal(await voiceFrontWindow(true, true, beat({ ...front, pid: null }), [1], now), null, 'no pid');
  assert.equal(await voiceFrontWindow(true, true, beat({ ...front, windowId: null }), [1], now), null, 'no window id');
  assert.equal(reads.length, 0, 'a reading intake has its beat');
});

test('while agentd\'s screen intake is paused or not yet known, a press reads the front window once and sends that', async () => {
  const beat = { front: { app: 'Mail', bundleId: 'com.apple.mail', pid: 702, windowId: 640, title: null, urlHost: null } } as AttentionSample;
  let reads = 0;
  const now = (w: { pid: number; windowId: number | null } | null) => async () => { reads += 1; return w; };
  assert.deepEqual(await voiceFrontWindow(true, false, beat, [1], now({ pid: 9, windowId: 3 })), { windowId: 3, pid: 9 },
    'the window in front now, not the beat from before the pause');
  assert.deepEqual(await voiceFrontWindow(true, false, null, [1], now({ pid: 9, windowId: 3 })), { windowId: 3, pid: 9 });
  assert.equal(await voiceFrontWindow(true, false, beat, [1, 9], now({ pid: 9, windowId: 3 })), null, 'her own window');
  assert.equal(await voiceFrontWindow(true, false, beat, [1], now({ pid: 9, windowId: null })), null, 'no window id');
  assert.equal(await voiceFrontWindow(true, false, beat, [1], now(null)), null, 'no front window');
  assert.equal(reads, 5);
});
