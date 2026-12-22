import assert from 'node:assert/strict';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { PERMISSION_KINDS } from '../../../protocol/ui-bridge/shell.mts';
import { mainDesktopAction } from '../src/common/desktop-action.ts';
import { checkRequest, RouteTable } from '../src/common/routes.ts';
import { collaborationEntry } from '../src/main/stream/entry.ts';
import { settle } from './wait.ts';
import type { FakeAnswer } from './fake-helper.ts';

function setup(f: { consented?: boolean; accept?: boolean } = {}) {
  const calls: unknown[] = [];
  const s = { grant: true, saved: true, enabled: true, consented: f.consented ?? true, accept: f.accept ?? true,
    scope: 'display' as 'display' | 'window' | 'desktop', hold: Promise.resolve(), asked: Promise.resolve() };
  const entry = collaborationEntry({
    client: { json: async (_, path, body) => {
      if (path === '/live/key') return { status: 200, body: { has_key: s.saved } };
      calls.push([path, body]);
      return { status: 200, body: {} };
    } },
    enabled: () => s.enabled, paused: () => false, focus: () => { calls.push('focus'); return true; },
    permissions: async (): Promise<FakeAnswer> => {
      await s.hold;
      return { ok: true, result: { accessibility: 'notApplicable', screenRecording: s.grant ? 'granted' : 'denied' } };
    },
    scope: () => s.scope,
    consented: () => s.consented,
    notice: async scope => { calls.push('notice:' + scope); await s.asked; return s.accept; },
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
  assert.deepEqual(calls, ['disabled', 'key', 'focus', ['/live/start', { scope: 'display', fps: 30, video: false }]]);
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
  await entry('stop');
  finish();
  await old;
  s.scope = 'window';
  await entry('start');
  assert.deepEqual(calls, [['/live/stop', undefined], ['/live/start', { scope: 'window', fps: 30, video: false }]]);
});

test('the first start shows one notice for the saved scope; declining starts nothing and accepting is kept', async () => {
  const { entry, calls, s } = setup({ consented: false, accept: false });
  await entry('start');
  assert.deepEqual(calls, ['notice:display']);
  s.accept = true;
  s.scope = 'desktop';
  await entry('start');
  await entry('start');
  assert.deepEqual(calls, ['notice:display', 'notice:desktop', 'consent', ['/live/start', { scope: 'desktop', fps: 30, video: false }],
    ['/live/start', { scope: 'desktop', fps: 30, video: false }]]);
});

test("the main window's start passes the same notice and grants as the wheel's, with the page's quality", async () => {
  const { entry, calls, s } = setup({ consented: false });
  const run = mainDesktopAction(undefined, (op, options) => entry(op, options));
  s.grant = false;
  assert.equal(await run(['collaborate', '{"fps":60,"video":true}'], null), null);
  assert.deepEqual(calls, ['grants']);
  s.grant = true;
  calls.length = 0;
  await run(['collaborate', '{"fps":60,"video":true}'], null);
  assert.deepEqual(calls, ['notice:display', 'consent', ['/live/start', { scope: 'display', fps: 60, video: true }]]);
});

test("the main window's stop while the first notice is open cancels that start, even when the notice is then accepted", async () => {
  const { entry, calls, s } = setup({ consented: false });
  const run = mainDesktopAction(undefined, (op, options) => entry(op, options));
  let answer!: () => void;
  s.asked = new Promise<void>(ok => { answer = ok; });
  const start = run(['collaborate', '{"fps":30,"video":false}'], null);
  await settle(4);
  assert.deepEqual(calls, ['notice:display']);
  assert.equal(await run(['collaborate', 'stop'], null), null);
  answer();
  await start;
  assert.deepEqual(calls, ['notice:display', ['/live/stop', undefined]]);
});

test('a page may not send the start itself: the route is the host\'s alone', () => {
  const checked = checkRequest(new RouteTable(routes), 'main', 'POST', '/live/start', { scope: 'display', fps: 30, video: false });
  assert.deepEqual(checked, { ok: false, reply: { status: 0, body: null, error: { code: 'route_class', detail: 'host_only' } } });
});

test('a restart from a timed-out panel keeps its quality and cannot revive a closed session', async () => {
  const { entry, calls } = setup();
  let visible = false;
  const resume = { current: () => visible, fps: 60 as const, video: true };
  await entry('start', resume);
  assert.deepEqual(calls, []);
  visible = true;
  await entry('start', resume);
  assert.deepEqual(calls, [['/live/start', { scope: 'display', fps: 60, video: true }]]);
});

test("each grant the start waits for is one plugins.json lists as screen_live's own", async () => {
  const declared: readonly string[] = PLUGINS.find((p) => p.id === 'screen_live')!.permissions;
  for (const kind of PERMISSION_KINDS) {
    const calls: unknown[] = [];
    const entry = collaborationEntry({
      client: { json: async (_, path) => (path === '/live/key' ? { status: 200, body: { has_key: true } } : { status: 200, body: {} }) },
      enabled: () => true, paused: () => false, focus: () => true,
      permissions: async (): Promise<FakeAnswer> => ({ ok: true, result: Object.fromEntries(PERMISSION_KINDS.map((k) => [k, k === kind ? 'denied' : 'granted'])) }),
      scope: () => 'display', consented: () => true, notice: async () => true, consent: () => {},
      inform: (reason) => calls.push(reason),
    });
    await entry('start');
    if (calls.includes('grants')) assert.ok(declared.includes(kind), kind);
  }
});
