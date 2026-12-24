// Whether Windows's captures leave her out, against a fake renderer link.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { CaptureExclusion } from '../src/main/renderer/captures.ts';
import type { CommandResult, LinkEvent } from '../src/main/renderer/link.ts';

function setup(t: TestContext, always: boolean) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = { always, restarts: 0, sent: [] as unknown[], answer: (_: CommandResult) => {}, emit: (_: LinkEvent) => {} };
  const captures = new CaptureExclusion({
    sendSetRender: (payload, onResult) => {
      s.sent.push(payload.hide_on_capture);
      s.answer = onResult!;
      return true;
    },
    on: (listener) => { s.emit = listener; return () => {}; },
  }, () => s.always, () => { s.restarts += 1; });
  const ok = () => { s.answer({ ok: true }); t.mock.timers.tick(1000); };
  s.emit({ kind: 'hello' } as LinkEvent);
  return { s, captures, ok };
}

test('with the setting off a share leaves her out once she confirmed it, again after her restart, and captures show her after it', (t) => {
  const { s, captures, ok } = setup(t, false);
  assert.deepEqual([s.sent, captures.excluded], [[], false]);
  captures.share(true);
  assert.deepEqual([s.sent, captures.excluded], [[true], false]);
  s.answer({ ok: true });
  assert.equal(captures.excluded, false, 'a track may still hold a picture from before');
  t.mock.timers.tick(1000);
  assert.equal(captures.excluded, true);
  s.emit({ kind: 'hello' } as LinkEvent);
  assert.deepEqual([s.sent, captures.excluded], [[true, true], false]);
  ok();
  assert.equal(captures.excluded, true);
  captures.share(false);
  assert.deepEqual([s.sent, captures.excluded], [[true, true, false], false]);
});

test('a share that ends before her answer leaves nothing excluded; one she refuses keeps the mask and does not restart her', (t) => {
  const { s, captures, ok } = setup(t, false);
  captures.share(true);
  const late = s.answer;
  captures.share(false);
  late({ ok: true });
  ok();
  assert.equal(captures.excluded, false);
  captures.share(true);
  s.answer({ ok: false, reason: 'invalid' });
  t.mock.timers.tick(1000);
  assert.deepEqual([captures.excluded, s.restarts], [false, 0]);
});

test('a saved change goes to her at once, waits for the end of a share, and restarts her when she refuses it', (t) => {
  const { s, captures, ok } = setup(t, true);
  assert.equal(captures.excluded, true);
  captures.share(true);
  s.always = false;
  captures.saved();
  assert.deepEqual([s.sent, captures.excluded], [[], true]);
  captures.share(false);
  ok();
  assert.deepEqual([s.sent, captures.excluded], [[false], false]);
  s.always = true;
  captures.saved();
  s.answer({ ok: false, reason: 'timeout' });
  assert.equal(s.restarts, 0);
  s.answer({ ok: false, reason: 'invalid' });
  assert.equal(s.restarts, 1);
});
