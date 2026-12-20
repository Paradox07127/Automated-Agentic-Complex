import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DraftEvent } from '../src/common/capture.ts';
import { type HelperAnswer } from '../src/common/push-to-talk.ts';
import { PanelDictation } from '../src/main/stream/dictation.ts';
import { settle } from './wait.ts';

function setup(overrides: Record<string, () => Promise<HelperAnswer>> = {}) {
  const requests: { op: string; data: Record<string, unknown> }[] = [];
  const sent: DraftEvent[] = [];
  const missing: string[] = [];
  const d = new PanelDictation({
    locale: async () => 'zh-CN', device: () => 'selected',
    missing: name => missing.push(name),
    async request(op, data = {}) {
      requests.push({ op, data });
      if (overrides[op]) return overrides[op]();
      return { ok: true, result: { microphone: 'granted', speech: 'granted', state: 'ready', text: ' 最 终 文 字 ' } };
    },
  }, e => sent.push(e));
  return { d, requests, sent, missing };
}

test('dictation belongs to one device and take, only the final text becomes an editable draft', async () => {
  const { d, requests, sent } = setup();
  await d.start('one');
  const mic = requests.find(r => r.op === 'mic.start')!.data;
  assert.equal(mic.device, 'selected');
  assert.equal(mic.live_preview, true);
  d.event('speech.partial', { session: 'another', text: 'wrong' });
  d.event('mic.level', { session: mic.session, rms: 0 });
  d.event('mic.level', { session: mic.session, rms: .28 });
  d.event('speech.partial', { session: mic.session, text: ' 最 初 ' });
  await d.finish('old');
  await Promise.all([d.finish('one'), d.finish('one')]);
  d.event('speech.partial', { session: mic.session, text: 'late' });
  assert.deepEqual(sent.map(e => e.kind), ['listening', 'level', 'level', 'partial', 'final']);
  assert.ok(sent[1].kind === 'level' && sent[1].level === 0 && sent[2].kind === 'level' && sent[2].level > 0);
  assert.deepEqual(sent.at(-1), { id: 'one', kind: 'final', text: '最终文字' });
  assert.equal(requests.filter(r => r.op === 'mic.stop').length, 1);
});

test('a lost microphone ends the take with nothing sent and says to connect one', async () => {
  const { d, requests, sent } = setup();
  await d.start('lost');
  const mic = requests.find(r => r.op === 'mic.start')!.data;
  d.event('mic.lost', { session: mic.session });
  await settle();
  assert.deepEqual(sent, [{ id: 'lost', kind: 'listening' }, { id: 'lost', kind: 'error', reason: 'noDevice' }]);
  assert.deepEqual(requests.filter(r => r.op === 'mic.stop').map(r => r.data), [{ session: mic.session, discard: true }]);
});

test('local recognition does not request permission for a remote speech service', async () => {
  const { d, sent, requests } = setup({ 'permissions.status': async () => ({ ok: true, result: { microphone: 'granted', speech: 'notDetermined' } }) });
  await d.start('local');
  assert.deepEqual(sent, [{ id: 'local', kind: 'listening' }]);
  assert.ok(!requests.some(r => r.op === 'permissions.request'));
  d.cancel();
});

test('closing during setup or recognition drops late results and releases only the old microphone', async () => {
  const open = Promise.withResolvers<HelperAnswer>(), stop = Promise.withResolvers<HelperAnswer>();
  const { d, requests, sent } = setup({ 'mic.start': () => open.promise, 'mic.stop': () => stop.promise });
  const started = d.start('old');
  await settle();
  d.cancel();
  open.resolve({ ok: true, result: {} });
  await started;
  const first = requests.find(r => r.op === 'mic.start')!;
  assert.deepEqual(requests.at(-1)?.data, { session: first.data.session, discard: true });
  assert.deepEqual(sent, []);
  await d.start('next');
  const finishing = d.finish('next');
  d.cancel('next');
  await d.start('current');
  stop.resolve({ ok: true, result: { text: 'discarded' } });
  await finishing;
  assert.deepEqual(sent, [{ id: 'next', kind: 'listening' }, { id: 'current', kind: 'listening' }]);
  d.cancel();
});

test('missing speech assets ask before downloading and do not open the microphone', async () => {
  const { d, requests, missing, sent } = setup({ 'speech.model': async () => ({ ok: true, result: { state: 'missing' } }) });
  await d.start('one');
  assert.deepEqual(requests.map(r => r.op), ['permissions.status', 'speech.model']);
  assert.deepEqual(missing, ['zh-CN']);
  assert.deepEqual(sent, [{ kind: 'error', reason: 'modelMissing', id: 'one' }]);
});
