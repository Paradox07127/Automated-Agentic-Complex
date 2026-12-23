// The collaboration bar's dictation over the Recorder it shares with 按住说话, on a fake helper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DraftEvent } from '../src/common/capture.ts';
import { type FakeAnswer, ok } from './fake-helper.ts';
import { Recorder, type TakeSink } from '../src/common/recorder.ts';
import { PanelDictation } from '../src/main/stream/dictation.ts';
import { settle } from './wait.ts';


function setup(overrides: Record<string, () => FakeAnswer | Promise<FakeAnswer>> = {}, downloading = false) {
  const requests: { op: string; data: Record<string, unknown> }[] = [], sent: DraftEvent[] = [], offered: string[] = [], marks: boolean[] = [];
  const recorder: Recorder = new Recorder({
    helper: { async request(op, data = {}) {
      requests.push({ op, data });
      return overrides[op]?.() ?? ok({ microphone: 'granted', state: 'ready', text: ' 最 终 文 字 ' });
    } },
    locale: null, device: () => 'selected', downloading: () => downloading, offer: (locale) => offered.push(locale), changed: () => marks.push(recorder.recording), log: () => {},
  });
  const d = new PanelDictation({ recorder, locale: async () => 'zh-CN' }, (e) => sent.push(e));
  return { d, recorder, requests, sent, offered, marks, mic: () => requests.filter((r) => r.op === 'mic.start').at(-1)!.data };
}

test('a take of the bar shows as recording until its end, and only the final text becomes an editable draft', async () => {
  const { d, recorder, requests, sent, marks, mic } = setup();
  await d.start('one');
  assert.deepEqual([mic().device, mic().level_events], ['selected', true]);
  recorder.event('speech.partial', { session: 'another', text: 'wrong' });
  recorder.event('mic.level', { session: mic().session, rms: 0 });
  recorder.event('mic.level', { session: mic().session, rms: .28 });
  recorder.event('speech.partial', { session: mic().session, text: ' 最 初 ' });
  await d.finish('old');
  await Promise.all([d.finish('one'), d.finish('one')]);
  recorder.event('speech.partial', { session: mic().session, text: 'late' });
  assert.deepEqual(sent.map((e) => e.kind), ['listening', 'level', 'level', 'partial', 'final']);
  assert.ok(sent[1]!.kind === 'level' && sent[1].level === 0 && sent[2]!.kind === 'level' && sent[2].level > 0);
  assert.deepEqual(sent.at(-1), { id: 'one', kind: 'final', text: '最终文字' });
  assert.deepEqual([requests.filter((r) => r.op === 'mic.stop').length, marks], [1, [true, false]]);
});

test('closing during setup or recognition drops late results and releases only the old microphone', async () => {
  const open = Promise.withResolvers<FakeAnswer>(), stop = Promise.withResolvers<FakeAnswer>();
  const { d, requests, sent } = setup({ 'mic.start': () => open.promise, 'mic.stop': () => stop.promise });
  const started = d.start('old');
  await settle();
  d.cancel();
  open.resolve(ok({}));
  await started;
  const first = requests.find((r) => r.op === 'mic.start')!;
  assert.deepEqual(requests.at(-1)?.data, { session: first.data.session, discard: true });
  assert.deepEqual(sent, []);
  await d.start('next');
  const finishing = d.finish('next');
  d.cancel('next');
  await d.start('current');
  stop.resolve(ok({ text: 'discarded' }));
  await finishing;
  assert.deepEqual(sent, [{ id: 'next', kind: 'listening' }, { id: 'current', kind: 'listening' }]);
  d.cancel();
});

test('a take let go while the recogniser loads gives what was said until then', async () => {
  const open = Promise.withResolvers<FakeAnswer>();
  const { d, requests, sent } = setup({ 'mic.start': () => open.promise });
  const started = d.start('one');
  await settle();
  await d.finish('one');
  await d.finish('one');
  open.resolve(ok({}));
  await started;
  assert.deepEqual([requests.map((r) => r.op).filter((op) => op.startsWith('mic.')), sent],
    [['mic.start', 'mic.pause', 'mic.stop'], [{ id: 'one', kind: 'final', text: '最终文字' }]]);
});

test('a take let go before the microphone was asked for records nothing', async () => {
  const { d, recorder, requests, sent } = setup();
  const started = d.start('one');
  await d.finish('one');
  await started;
  assert.deepEqual([requests.some((r) => r.op === 'mic.start'), recorder.recording, sent], [false, false, [{ id: 'one', kind: 'error', reason: 'short_audio' }]]);
});

test('one take at a time: the bar neither records over a press nor ends it', async () => {
  const { d, recorder, requests, sent } = setup();
  const press: TakeSink = { silence: () => {}, lost: () => {} };
  assert.equal(await recorder.start(press, { locale: async () => 'zh-CN' }), null);
  await d.start('one');
  d.cancel();
  assert.deepEqual([sent, requests.filter((r) => r.op.startsWith('mic.')).length, recorder.recording], [[{ id: 'one', kind: 'error', reason: 'micBusy' }], 1, true]);
});

test('each way a take fails says why and leaves no microphone open', async () => {
  const event = (name: string, data: object) => (s: ReturnType<typeof setup>) => s.recorder.event(name, { session: s.mic().session, ...data });
  const ends: [string, Record<string, () => FakeAnswer>, ((s: ReturnType<typeof setup>) => void) | null][] = [
    ['languageUnsupported', { 'speech.model': () => ok({ state: 'unsupported' }) }, null],
    ['modelMissing', { 'speech.model': () => ok({ state: 'missing' }) }, null],
    ['modelMissing', { 'mic.start': () => ({ ok: false, error: { code: 'model_missing', message: '' } }), 'speech.model': (() => {
      const states = ['ready', 'missing'];
      return () => ok({ state: states.shift() });
    })() }, null],
    ['transcription_failed', {}, event('mic.silence', { heard: false })],
    ['noDevice', {}, event('mic.lost', {})],
  ];
  for (const [reason, helper, end] of ends) {
    const s = setup(helper);
    s.recorder.keep = 'listening';
    await s.d.start('one');
    end?.(s);
    await settle();
    assert.deepEqual([s.sent.at(-1), s.recorder.recording], [{ id: 'one', kind: 'error', reason }, false], reason);
    assert.equal(s.requests.filter((r) => r.op === 'mic.stop').length, end === null ? 0 : 1, reason);
    assert.deepEqual(s.offered, reason === 'modelMissing' ? ['zh-CN'] : [], reason);
  }
  const loading = setup({}, true);
  await loading.d.start('one');
  assert.deepEqual([loading.sent, loading.requests.some((r) => r.op === 'speech.model')], [[{ id: 'one', kind: 'error', reason: 'modelDownloading' }], false]);
});
