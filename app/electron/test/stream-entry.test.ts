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
  const s = { grant: true, payer: 'key' as string | null, serves: null as string | null, enabled: true, consented: f.consented ?? true, accept: f.accept ?? true,
    scope: 'display' as 'display' | 'window', hold: Promise.resolve(), asked: Promise.resolve(), stopping: Promise.resolve() };
  const entry = collaborationEntry({
    client: { json: async (_, path, body) => {
      if (path === '/live/key') return { status: 200, body: { payer: s.payer } };
      calls.push([path, body]);
      if (path === '/live/stop') await s.stopping;
      if (path === '/live/start' && s.serves && s.serves !== s.payer) {
        s.payer = s.serves;
        return { status: 409, body: { error: 'account_changed' } };
      }
      return { status: 200, body: {} };
    } },
    starting: () => undefined, enabled: () => s.enabled, paused: () => false, focus: () => { calls.push('focus'); return true; },
    permissions: async (): Promise<FakeAnswer> => {
      await s.hold;
      return { ok: true, result: { accessibility: 'notApplicable', screenRecording: s.grant ? 'granted' : 'denied' } };
    },
    scope: () => s.scope,
    consented: payer => s.consented && payer === 'key',
    notice: async (scope, payer) => { calls.push('notice:' + scope + (payer === 'key' ? '' : ':' + payer)); await s.asked; return s.accept; },
    consent: () => { calls.push('consent'); s.consented = true; },
    inform: reason => calls.push(reason),
  });
  return { entry, calls, s };
}

test('an account that serves in place of a key has a notice of its own first', async () => {
  const { entry, calls, s } = setup();
  s.payer = 'claude';
  await entry('start');
  assert.deepEqual(calls, ['notice:display:claude', 'consent', ['/live/start', { scope: 'display', payer: 'claude' }]]);
});

test('an account that changed while its notice was open gets no picture before a notice of its own', async () => {
  const { entry, calls, s } = setup({ consented: false });
  s.payer = 'chatgpt';
  s.serves = 'claude';
  await entry('start');
  assert.deepEqual(calls, ['notice:display:chatgpt', 'consent', ['/live/start', { scope: 'display', payer: 'chatgpt' }],
    'notice:display:claude', 'consent', ['/live/start', { scope: 'display', payer: 'claude' }]]);
});

test('a start sends the saved scope without a question; revoked grants or a concurrent stop win', async () => {
  const { entry, calls, s } = setup();
  s.enabled = false;
  await entry('start');
  s.enabled = true;
  s.payer = null;
  await entry('start');
  s.payer = 'key';
  await entry('focus');
  await entry('start');
  assert.deepEqual(calls, ['disabled', 'model', 'focus', ['/live/start', { scope: 'display', payer: 'key' }]]);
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
  assert.deepEqual(calls, [['/live/stop', undefined], ['/live/start', { scope: 'window', payer: 'key' }]]);
});

test('the first start shows one notice for the saved scope; declining starts nothing and accepting is kept', async () => {
  const { entry, calls, s } = setup({ consented: false, accept: false });
  await entry('start');
  assert.deepEqual(calls, ['notice:display']);
  s.accept = true;
  s.scope = 'window';
  await entry('start');
  await entry('start');
  assert.deepEqual(calls, ['notice:display', 'notice:window', 'consent', ['/live/start', { scope: 'window', payer: 'key' }],
    ['/live/start', { scope: 'window', payer: 'key' }]]);
});

test("a session starts on the AI engine's key, and on the chat's model only after its own notice", async () => {
  const { entry, calls, s } = setup();
  await entry('start');
  assert.deepEqual(calls, [['/live/start', { scope: 'display', payer: 'key' }]]);
  calls.length = 0;
  s.payer = 'chat';
  s.accept = false;
  await entry('start');
  assert.deepEqual(calls, ['notice:display:chat'], 'the accepted notice named OpenAI');
  s.accept = true;
  await entry('start');
  assert.deepEqual(calls.slice(1), ['notice:display:chat', 'consent', ['/live/start', { scope: 'display', payer: 'chat' }]]);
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
    assert.deepEqual(calls.slice(-3), ['notice:window', 'consent', ['/live/start', { scope: 'window', payer: 'key' }]]);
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
  assert.deepEqual(calls, [['/live/start', { scope: 'display', payer: 'key' }]]);
});
