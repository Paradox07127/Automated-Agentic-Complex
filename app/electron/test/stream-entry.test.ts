import assert from 'node:assert/strict';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { mainDesktopAction } from '../src/common/desktop-action.ts';
import { checkRequest, RouteTable } from '../src/common/routes.ts';
import { collaborationEntry } from '../src/main/stream/entry.ts';
import { settle } from './wait.ts';
import type { FakeAnswer } from './fake-helper.ts';

function setup(f: { consented?: boolean; accept?: boolean } = {}) {
  const calls: unknown[] = [];
  const s = { grant: true, saved: true, shared: false, chat: false, enabled: true, consented: f.consented ?? true, accept: f.accept ?? true,
    scope: 'display' as 'display' | 'window', hold: Promise.resolve(), asked: Promise.resolve(), stopping: Promise.resolve() };
  const entry = collaborationEntry({
    client: { json: async (_, path, body) => {
      if (path === '/live/key') return { status: 200, body: { has_key: s.saved, shared: s.shared, chat: s.chat } };
      calls.push([path, body]);
      if (path === '/live/stop') await s.stopping;
      return { status: 200, body: {} };
    } },
    starting: () => undefined, enabled: () => s.enabled, paused: () => false, focus: () => { calls.push('focus'); return true; },
    permissions: async (): Promise<FakeAnswer> => {
      await s.hold;
      return { ok: true, result: { accessibility: 'notApplicable', screenRecording: s.grant ? 'granted' : 'denied' } };
    },
    scope: () => s.scope,
    consented: chat => s.consented && !chat,
    notice: async (scope, chat) => { calls.push('notice:' + scope + (chat ? ':chat' : '')); await s.asked; return s.accept; },
    consent: () => { calls.push('consent'); s.consented = true; },
    inform: reason => calls.push(reason),
  });
  return { entry, calls, s };
}

test('a start sends the saved scope without a question; revoked grants or a concurrent stop win', async () => {
  const { entry, calls, s } = setup();
  s.enabled = false;
  await entry('start');
  s.enabled = true;
  s.saved = false;
  await entry('start');
  s.saved = true;
  await entry('focus');
  await entry('start');
  assert.deepEqual(calls, ['disabled', 'model', 'focus', ['/live/start', { scope: 'display' }]]);
  calls.length = 0;
  s.grant = false;
  await entry('start');
  assert.deepEqual(calls, ['grants']);
  s.grant = true;
  calls.length = 0;
  let finish!: () => void;
  s.hold = new Promise<void>(ok => { finish = ok; });
  const old = entry('start');
  await settle(4);
  const wait = Promise.withResolvers<void>();
  s.stopping = wait.promise;
  const stop = entry('stop');
  finish();
  await old;
  s.scope = 'window';
  const next = entry('start');
  await settle();
  assert.deepEqual(calls, [['/live/stop', undefined]], 'a late stop must not reach the new session');
  wait.resolve();
  await Promise.all([stop, next]);
  assert.deepEqual(calls, [['/live/stop', undefined], ['/live/start', { scope: 'window' }]]);
});

test('the first start shows one notice for the saved scope; declining starts nothing and accepting is kept', async () => {
  const { entry, calls, s } = setup({ consented: false, accept: false });
  await entry('start');
  assert.deepEqual(calls, ['notice:display']);
  s.accept = true;
  s.scope = 'window';
  await entry('start');
  await entry('start');
  assert.deepEqual(calls, ['notice:display', 'notice:window', 'consent', ['/live/start', { scope: 'window' }],
    ['/live/start', { scope: 'window' }]]);
});

test("a session starts on the AI engine's key, and on the chat's model only after its own notice", async () => {
  const { entry, calls, s } = setup();
  s.saved = false;
  s.shared = s.chat = true;
  await entry('start');
  assert.deepEqual(calls, [['/live/start', { scope: 'display' }]]);
  calls.length = 0;
  s.shared = s.accept = false;
  await entry('start');
  assert.deepEqual(calls, ['notice:display:chat'], 'the accepted notice named OpenAI');
  s.accept = true;
  await entry('start');
  assert.deepEqual(calls.slice(1), ['notice:display:chat', 'consent', ['/live/start', { scope: 'display' }]]);
});

test('stopping or losing the service invalidates the open notice without blocking a fresh start', async () => {
  for (const stop of [true, false]) {
    const { entry, calls, s } = setup({ consented: false });
    const run = mainDesktopAction((op) => entry(op));
    const answer = Promise.withResolvers<void>();
    s.asked = answer.promise;
    const start = run(['collaborate', 'start'], null);
    await settle(4);
    assert.deepEqual(calls, ['notice:display']);
    if (stop) assert.equal(await run(['collaborate', 'stop'], null), null);
    else entry.cancelStart();
    answer.resolve();
    await start;
    assert.deepEqual(calls, stop ? ['notice:display', ['/live/stop', undefined]] : ['notice:display']);
    s.scope = 'window';
    await entry('start');
    assert.deepEqual(calls.slice(-3), ['notice:window', 'consent', ['/live/start', { scope: 'window' }]]);
  }
});

test('a page may not send the start itself: the route is the host\'s alone', () => {
  const checked = checkRequest(new RouteTable(routes), 'main', 'POST', '/live/start', { scope: 'display' });
  assert.deepEqual(checked, { ok: false, reply: { status: 0, body: null, error: { code: 'surface_not_allowed', detail: 'main' } } });
});

test('a restart from a timed-out panel cannot revive a closed session', async () => {
  const { entry, calls } = setup();
  const panel = new AbortController();
  panel.abort();
  await entry('start', panel.signal);
  assert.deepEqual(calls, []);
  await entry('start', new AbortController().signal);
  assert.deepEqual(calls, [['/live/start', { scope: 'display' }]]);
});
