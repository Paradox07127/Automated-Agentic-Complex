import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Recorder, type TakeSink } from '../src/common/recorder.ts';
import { ok } from './fake-helper.ts';

test('each take gets the confirmed echo cancellation and only its own changes', async () => {
  const states: boolean[] = [], starts: Record<string, unknown>[] = [];
  const sink: TakeSink = { silence() {}, lost() {}, echoCancelled: on => states.push(on) };
  const recorder = new Recorder({
    helper: { async request(op, params = {}) {
      if (op === 'mic.start') {
        starts.push(params);
        return ok({ echo_cancelled: starts.length === 2 });
      }
      return ok({ microphone: 'granted', state: 'ready' });
    } },
    locale: 'en-US', device: () => '', downloading: () => false, offer() {}, changed() {}, log() {},
  });
  const locale = async () => 'en-US';
  assert.equal(await recorder.start(sink, { locale, echoCancel: true }), null);
  recorder.event('mic.echo', { session: starts[0].session, echo_cancelled: true });
  await recorder.cancel(sink);
  assert.equal(await recorder.start(sink, { locale, echoCancel: true }), null);
  recorder.event('mic.echo', { session: starts[0].session, echo_cancelled: false });
  recorder.event('mic.echo', { session: starts[1].session, echo_cancelled: false });
  await recorder.cancel(sink);
  assert.equal(await recorder.start(sink, { locale }), null);
  assert.deepEqual(starts.map(p => p.echo_cancel), [true, true, undefined]);
  assert.deepEqual(states, [false, true, true, false, false]);
  await recorder.cancel(sink);
});
