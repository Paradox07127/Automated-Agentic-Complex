// 按住说话 wired as index.ts wires it, end to end: a fake platform helper in Node under HelperSupervisor sends ptt.down,
// and ptt.up; the transcript reaches a local fake agentd's POST /say and the hints follow. No microphone,
// hot key or permission prompt is touched.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AttentionSample } from '../src/common/attention.ts';
import { PushToTalk, type VoiceHint, voiceFrontWindow } from '../src/common/push-to-talk.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { opsOf } from '../src/main/helper/client.ts';
import { HelperSupervisor } from '../src/main/helper/supervisor.ts';
import { flushLogs } from '../src/main/log.ts';
import { until } from './wait.ts';

/** A helper with every grant whose user holds the key 0.4 s once it is registered and says 明天 下午三点 meanwhile. */
const FAKE = String.raw`
const send = (m) => process.stdout.write(JSON.stringify({ v: 1, ...m }) + '\n');
let seq = 0;
const event = (name, data) => send({ event: name, seq: ++seq, data });
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let n = buffer.indexOf('\n'); n !== -1; n = buffer.indexOf('\n')) {
    const line = buffer.slice(0, n);
    buffer = buffer.slice(n + 1);
    const { id, op, params } = JSON.parse(line);
    if (op === 'hello') {
      send({ id, ok: true, result: { protocol: 1, platform: 'macos', os_version: 'x', arch: 'arm64', pid: process.pid,
        ops: ${JSON.stringify([...opsOf('macos'), 'speech.fetch'])},
        events: ['ptt.down', 'ptt.up', 'mic.level', 'speech.started'] } });
    } else if (op === 'ptt.register') {
      send({ id, ok: true, result: { registered: true } });
      setTimeout(() => event('ptt.down', {}), 50);
    } else if (op === 'permissions.status') {
      send({ id, ok: true, result: { accessibility: 'granted', screenRecording: 'granted', microphone: 'granted', automation: 'granted',
        inputMonitoring: 'granted' } });
    } else if (op === 'speech.model') {
      send({ id, ok: true, result: { state: 'ready', bytes: null, source: 'apple' } });
    } else if (op === 'mic.devices') {
      send({ id, ok: true, result: { devices: [{ id: 'm1', name: 'Mic', default: true }] } });
    } else if (op === 'mic.start') {
      send({ id, ok: true, result: { session: params.session, locale: params.locale, device: null, echo_cancelled: false } });
      event('mic.level', { session: params.session, rms: 0.05 });
      setTimeout(() => event('speech.started', { session: params.session, began_at: Date.now() / 1000 }), 200);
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

test('ptt.down → hold, mic.start, speech.started → barge-in, ptt.up → mic.stop → POST /say with the text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptt-'));
  const said: unknown[] = [], stopped: unknown[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
    req.on('end', () => {
      assert.equal(req.headers.authorization, 'Bearer token');
      if (req.url === '/speech/hold' || req.url === '/turn/cancel') stopped.push([req.url, JSON.parse(body)]);
      if (req.url === '/say') said.push(JSON.parse(body));
      res.writeHead(req.url === '/speech/hold' ? 200 : 202, { 'Content-Type': 'application/json' }).end(JSON.stringify({ line_id: 'l1', generation: 3 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  mkdirSync(join(dir, 'agentd'));
  const runtime = join(dir, 'agentd', 'ui-runtime.json');
  writeFileSync(runtime, JSON.stringify({ base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, ui_token: 'token' }));
  const script = join(dir, 'fake.cjs');
  writeFileSync(script, FAKE);
  const client = new AgentdClient(runtime), stops: (number | undefined)[] = [], logs: string[] = [];
  const hints: (VoiceHint | null)[] = [];
  let ptt: PushToTalk | null = null;
  const helper = new HelperSupervisor({ executable: process.execPath, prefix: [script], supportDir: join(dir, 's'), agentdStateDir: join(dir, 'agentd'),
    clientVersion: 'test', onStatus: (s) => ptt?.helper(s.kind === 'running'), onEvent: (e) => ptt?.event(e.event, e.data) });
  ptt = new PushToTalk('control+option+space', {
    chatOn: () => true,
    helper, agentd: async (method, path, json) => {
      const r = await client.request(method, path, json);
      return { status: r.status, body: r.body.toString('utf8') };
    },
    stopSpeech: (g) => stops.push(g), onHint: (h) => hints.push(h), locale: async () => 'zh-CN',
    // This press gets its hold reply before mic.start. The timeout path has its own clock test.
    now: Date.now, after: () => () => {},
    log: (line) => logs.push(line),
    platform: 'mac',
    senseVoice: false,
    savedHotkey: () => 'control+option+space', refused: () => {}, notify: () => {}, escape: { hold: () => {}, release: () => {} },
    sharedVoice: () => null, frontWindow: async () => null, micDevice: () => '', onDockEnd: () => {}, onRecording: () => {},
  });
  try {
    ptt.agentd(true);
    helper.start();
    assert.ok(await until(10, () => said.length === 1), `${logs.join('\n')}\n${JSON.stringify(hints)}`);
    assert.deepEqual([stopped, stops], [[['/speech/hold', { on: true }], ['/turn/cancel', { reason: 'barge_in', speaking: true }]], [undefined, undefined, 3]],
      'the press silences her, speech stops her');
    const sent = said[0] as { text: string; source: string; voice_timing: Record<string, number> };
    assert.deepEqual([sent.text, sent.source], ['明天下午三点', 'voice']);
    const { pressed_ms: pressed, released_ms: released, final_ms: final } = sent.voice_timing;
    assert.ok(pressed! <= released! && released! <= final! && released! - pressed! >= 300, JSON.stringify(sent.voice_timing));
    assert.ok(await until(5, () => hints.at(-1)?.kind === 'sent'));
  } finally {
    await helper.stop();
    server.closeAllConnections();
    server.close();
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the window a press sends is the front one: the last beat\'s while the intake reads, else one read now; none while 屏幕识读 is off or it is her own', async () => {
  const beat = { front: { pid: 702, windowId: 640 } } as AttentionSample;
  const front = (screenReading: boolean, reading: boolean, sample: AttentionSample | null, own: number[]) =>
    voiceFrontWindow(screenReading, reading, sample, own, async () => ({ pid: 9, windowId: 3 }));
  assert.deepEqual(await front(true, true, beat, [1]), { windowId: 640, pid: 702 });
  assert.deepEqual(await front(true, false, beat, [1]), { windowId: 3, pid: 9 }, 'the beat is from before the pause');
  for (const reading of [true, false]) assert.equal(await front(false, reading, beat, [1]), null, '屏幕识读 off');
  assert.equal(await front(true, true, beat, [702]), null, 'her own window');
  assert.equal(await front(true, false, beat, [9]), null, 'her own window');
  assert.equal(await front(true, true, null, [1]), null, 'no beat');
});
