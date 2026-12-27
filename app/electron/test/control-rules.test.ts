// Who controls the computer, from the shell's side: a stopped run never acts again, the user's next line starts free of that
// Stop, an act whose reply was lost is never repeated, an act needs a working input watch, and every kind of step yields to
// the user's own input. agent/agentd/tests/test_control_rules.py holds agentd to the same five. No real window is touched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseBlacklist } from '../src/common/attention.ts';
import { ControlHost } from '../src/main/control/host.ts';
import { LiveStream } from '../src/main/stream/live.ts';
import { attentionSample, err, type FakeAnswer, ok } from './fake-helper.ts';
import { settle } from './wait.ts';

const BOUNDS = { x: 0, y: 0, width: 800, height: 600 };
const TARGET = { pid: 702, window_id: 640 };
const NO_RULES = parseBlacklist({ mode: 'deny' });
type Reply = { result?: Record<string, unknown>; error?: { code: string } };

/** The control host and the collaboration on one fake helper and one clock, which moves only by `wait`. */
async function shell() {
  let clock = 1_000_000, conn = 0, looks = 0;
  const timers: { at: number; done: () => void }[] = [];
  const replies = new Map<number, (r: Reply) => void>(), told: Record<string, unknown>[] = [], sent: unknown[] = [];
  let feed: (e: { event: string; data: string }) => void = () => {};
  const answers: Record<string, (p: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>> = {
    'apps.running': () => ok({ apps: [{ pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit', launched_at: 1 }] }),
    'windows.list': () => ok({ windows: [{ window_id: 640, pid: 702, bounds: BOUNDS, layer: 0, title: 'notes' }] }),
    'input.watch': (p) => ok({ watching: p.enabled === true }),
    'input.modifiers': () => ok({ shift: false, control: false, meta: false, alt: false }),
    'attention.sample': () => ok({ locked: false, secure_input: false, focus_clear: true }),
    'control.observe': () => ok({ snapshot_id: `look-${++looks}`, tree: 'e1 button Save', mode: 'full', lines: 1, truncated: false,
      elements: [{ element_id: 'e1', role: 'AXButton', enabled: true, actions: ['AXPress'], bounds: BOUNDS }], focused: null,
      selected_text: null, pointer: null, image_sensitive: false }),
    'control.act': (p) => { sent.push(p); return ok({ effect: 'confirmed' }); },
    'control.listen': () => ok({}),
    'control.respond': (p) => { replies.get(p.conn as number)!(p.response as Reply); return ok({ sent: true }); },
  };
  const helper = { request: async (op: string, p: Record<string, unknown> = {}) => answers[op]?.(p) ?? err('unsupported') };
  const common = { helper: helper as never, blacklist: () => NO_RULES, ownPids: () => [50], panelFocused: () => false,
    now: () => clock, log: () => {} };
  const live = new LiveStream({ ...common, pointer: () => ({ x: 0, y: 0 }), changed: () => {}, pixels: () => null, measurePage: () => undefined, panel: () => {},
    notice: () => {}, enabled: () => true, paused: () => false,
    feed: (on) => { feed = on; return () => {}; },
    agentd: { json: async (method, path, body) => {
      if (path === '/live/input') told.push(body as Record<string, unknown>);
      return { status: 200, body: method === 'GET' ? { on: true, wanted: true, session_id: 'live', watch_input: true } : {} };
    } } });
  const host = new ControlHost({ ...common, endpoint: 'none', enabled: () => ({ read: true, act: true, images: false }),
    newId: () => 'id', onState: () => {}, aside: (run) => live.aside(run), focusSafe: () => live.mayAct(),
    sleep: (ms, signal) => new Promise((done) => {
      timers.push({ at: clock + ms, done });
      signal.addEventListener('abort', () => done(), { once: true });
    }) });
  host.helper(true);
  live.helper(true);
  live.agentd(true);
  await settle(5);
  live.sampled(attentionSample());
  const wait = async (ms: number) => {
    const end = clock + ms;
    for (;;) {
      await settle(40);
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      timers.splice(timers.indexOf(next), 1);
      clock = Math.max(clock, next.at);
      next.done();
    }
    clock = end;
    await settle(40);
  };
  const ask = async (run: string, method: string, params: Record<string, unknown> = {}): Promise<Reply> => {
    const n = ++conn, reply = new Promise<Reply>((resolve) => { replies.set(n, resolve); });
    host.event('control.request', { conn: n, request: { id: n, method, params, session_id: run } });
    let r: Reply | undefined;
    void reply.then((v) => { r = v; });
    for (let i = 0; i < 40 && r === undefined; i += 1) await wait(300);
    assert.ok(r, `${method} was not answered`);
    return r;
  };
  const look = (run: string) => ask(run, 'desktop_observe', { target: TARGET, streaming: true });
  const press = (run: string, seen: Reply) => ask(run, 'desktop_act', { snapshot_id: seen.result?.snapshot_id, action: 'press', element_id: 'e1' });
  return { host, ask, wait, look, press, answers, sent,
    /** Looks and presses; the refusal's code, undefined when it went out. */
    async act(run: string): Promise<string | undefined> {
      const seen = await look(run);
      return seen.error?.code ?? (await press(run, seen)).error?.code;
    },
    touch(data: Record<string, unknown> = { kind: 'mouse_down' }) {
      for (const one of [live, host]) one.event('input.activity', data);
    },
    /** A collaboration's request `run` may act from now on. */
    async collaborate(run: string) {
      feed({ event: 'live.notice', data: JSON.stringify({ session_id: 'live', code: 'acting', token: 'notice' }) });
      assert.deepEqual((await ask(run, 'desktop_watch')).result, {});
      told.length = 0;
    },
    /** What agentd heard of the user's own input since. */
    heard: () => told.map((t) => t.phase),
    end() { void host.stop(); live.agentd(false); } };
}

test('a stopped run never acts again, a cancel or a new helper changes nothing; the run of the user\'s next line acts', async () => {
  const s = await shell();
  assert.equal(await s.act('one'), undefined);
  const seen = await s.look('one');
  void s.host.stopControl();
  assert.equal((await s.press('one', seen)).error?.code, 'stopped');
  await s.ask('one', 'desktop_cancel');
  assert.equal(await s.act('one'), 'stopped');
  s.host.helper(false);
  s.host.helper(true);
  await s.wait(0);
  assert.equal(await s.act('one'), 'stopped');
  assert.equal(s.sent.length, 1);
  await s.ask('one', 'desktop_release');
  assert.equal(await s.act('two'), undefined);
  assert.equal(s.sent.length, 2);
  s.end();
});

test('an act whose reply was lost is not sent again', async () => {
  const s = await shell();
  const act = s.answers['control.act']!;
  s.answers['control.act'] = (p) => { void act(p); return err('helper_timeout'); };
  const seen = await s.look('one');
  assert.equal((await s.press('one', seen)).error?.code, 'native_error');
  assert.equal((await s.press('one', seen)).error?.code, 'stale_snapshot');
  assert.equal(s.sent.length, 1);
  s.end();
});

test('without a working input watch nothing is acted on', async () => {
  const s = await shell();
  s.answers['input.watch'] = () => err('permission_denied');
  assert.equal(await s.act('one'), 'input_monitor_unavailable');
  assert.deepEqual(s.sent, []);
  s.end();
});

test('the user\'s own input stops the next act, and agentd hears of it at once, before any act and for a step that is none', async () => {
  for (const data of [{ kind: 'key' }, { kind: 'mouse_down' }, { kind: 'scroll' }, { kind: 'move', motion: 'continuous' }, { kind: 'move', motion: 'drag' }]) {
    const s = await shell();
    await s.collaborate('one');
    s.touch({ ...data, own: true });
    await s.wait(700);
    assert.deepEqual(s.heard(), [], 'input in her own windows');
    const seen = await s.look('one');
    s.touch(data);
    await s.wait(0);
    assert.equal(s.heard().length, 1, JSON.stringify(data));
    assert.equal((await s.press('one', seen)).error?.code, 'user_paused');
    assert.deepEqual(s.sent, []);
    s.end();
  }
});
