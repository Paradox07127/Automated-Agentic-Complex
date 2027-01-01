// Whether Windows's captures leave her out, against a fake renderer link.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { CaptureExclusion } from '../src/main/renderer/captures.ts';
import type { CommandResult, LinkEvent } from '../src/main/renderer/link.ts';

type Mode = 'always' | 'together' | 'never';

function setup(t: TestContext, mode: Mode) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = { mode, linked: true, restarts: 0, sent: [] as unknown[], answer: (_: CommandResult) => {}, emit: (_: LinkEvent) => {} };
  const captures = new CaptureExclusion({
    sendSetRender: (payload, onResult) => {
      if (!s.linked) return false;
      s.sent.push(payload.hide_on_capture);
      s.answer = onResult!;
      return true;
    },
    on: (listener) => { s.emit = listener; return () => {}; },
  }, () => s.mode, () => { s.restarts += 1; });
  const ok = () => { s.answer({ ok: true }); t.mock.timers.tick(1000); };
  const launched = () => {
    s.emit({ kind: 'lost', reason: 'exited' } as LinkEvent);
    captures.started();
  };
  const hello = () => { s.emit({ kind: 'hello' } as LinkEvent); };
  launched();
  hello();
  return { s, captures, ok, launched, hello };
}

test('at `together` a share leaves her out once she confirmed it, again after her restart, and captures show her after it', (t) => {
  const { s, captures, ok, launched, hello } = setup(t, 'together');
  assert.deepEqual([s.sent, captures.excluded], [[], false]);
  captures.share(true);
  assert.deepEqual([s.sent, captures.excluded], [[true], false]);
  s.answer({ ok: true });
  assert.equal(captures.excluded, false, 'a track may still hold a picture from before');
  t.mock.timers.tick(1000);
  assert.equal(captures.excluded, true);
  launched();
  hello();
  assert.deepEqual([s.sent, captures.excluded], [[true, true], false]);
  ok();
  assert.equal(captures.excluded, true);
  captures.share(false);
  assert.deepEqual([s.sent, captures.excluded], [[true, true, false], false]);
});

test('a share that ends before her answer leaves nothing excluded; one she refuses keeps the mask and does not restart her', (t) => {
  const { s, captures, ok } = setup(t, 'together');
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

test('a setting changed while she starts is sent once she is linked: she was launched with the one before', (t) => {
  const { s, captures, ok, launched, hello } = setup(t, 'always');
  s.linked = false;
  launched();
  s.mode = 'never';
  captures.saved();
  s.linked = true;
  hello();
  ok();
  assert.deepEqual([s.sent, captures.excluded], [[false], false]);
  launched();
  s.mode = 'always';
  hello();
  assert.deepEqual([s.sent, captures.excluded], [[false, true], false]);
  ok();
  assert.equal(captures.excluded, true);
  s.emit({ kind: 'lost', reason: 'closed' } as LinkEvent);
  hello();
  assert.deepEqual([s.sent, captures.excluded], [[false, true, true], false], 'the same one linked again is asked anew');
});

test('a saved change goes to her at once, waits for the end of a share, and restarts her when she refuses it', (t) => {
  const { s, captures, ok } = setup(t, 'always');
  assert.equal(captures.excluded, true);
  captures.share(true);
  s.mode = 'together';
  captures.saved();
  assert.deepEqual([s.sent, captures.excluded], [[], true]);
  captures.share(false);
  ok();
  assert.deepEqual([s.sent, captures.excluded], [[false], false]);
  s.mode = 'always';
  captures.saved();
  s.answer({ ok: false, reason: 'timeout' });
  assert.equal(s.restarts, 0);
  s.answer({ ok: false, reason: 'invalid' });
  assert.equal(s.restarts, 1);
});

test('at `never` a share leaves her in every capture, and chosen during one it puts her back at once', (t) => {
  const { s, captures, ok } = setup(t, 'never');
  captures.share(true);
  assert.deepEqual([s.sent, captures.excluded], [[], false]);
  s.mode = 'together';
  captures.saved();
  ok();
  assert.equal(captures.excluded, true);
  s.mode = 'never';
  captures.saved();
  assert.deepEqual([s.sent, captures.excluded], [[true, false], false]);
});

test('while a program plays a game she is left out whatever the setting, again after her restart, and then the setting holds', (t) => {
  const { s, captures, ok, launched, hello } = setup(t, 'never');
  captures.gameDriven(true);
  ok();
  assert.deepEqual([s.sent, captures.excluded], [[true], true]);
  launched();
  hello();
  ok();
  assert.deepEqual([s.sent, captures.excluded], [[true, true], true]);
  captures.gameDriven(false);
  const late = s.answer;
  captures.gameDriven(true);
  s.answer({ ok: false, reason: 'invalid' });
  captures.gameDriven(false);
  late({ ok: false, reason: 'invalid' });
  assert.equal(s.restarts, 0, 'a game in play goes on, and a later request has its own answer');
  ok();
  assert.deepEqual([s.sent, captures.excluded], [[true, true, false, true, false], false]);
});

test('a refusal in a game restarts her once the setting asks for the same, at once or after a share, and never for the game alone', (t) => {
  const { s, captures } = setup(t, 'never');
  captures.gameDriven(true);
  s.answer({ ok: false, reason: 'invalid' });
  assert.equal(s.restarts, 0, 'her next start would show her again');
  captures.share(true);
  s.mode = 'always';
  captures.saved();
  assert.equal(s.restarts, 0);
  captures.share(false);
  captures.gameDriven(false);
  assert.deepEqual([s.sent, s.restarts, captures.excluded], [[true], 1, false]);
});
