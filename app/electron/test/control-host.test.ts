// The computer control host (src/main/control/host.ts): its request handling, on a fake
// platform helper that hands agentd's requests to the host as `control.request` events and returns the host's
// `control.respond` answers in agentd's place, and a fake clock. Nothing here observes, acts on or reads a real window.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import type { StreamEvent } from '../src/common/page.ts';
import { controlEndpoint } from '../src/common/agentd.ts';
import { controlTokenPath } from '../src/common/computer-control.ts';
import { i18n } from '../src/common/i18n.ts';
import { ControlHost } from '../src/main/control/host.ts';
import { HelperSupervisor } from '../src/main/helper/supervisor.ts';
import { flushLogs } from '../src/main/log.ts';
import { computerUseOps } from '../src/main/ops/computer-use.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { shellPlatform } from '../src/main/platform/index.ts';
import { settle, until } from './wait.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
const err = (code: string): HelperAnswer => ({ ok: false, error: { code } });
type Answer = HelperAnswer | ((params: Record<string, unknown>, signal?: AbortSignal, watcher?: string) => HelperAnswer | Promise<HelperAnswer>);
type Reply = { id: unknown; result?: Record<string, unknown>; error?: { code: string; message: string; dispatched?: boolean } };

const OWN = 50;
const APPS = [
  { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit', launched_at: 1000 },
  { pid: 800, name: 'Notes', app_id: 'com.apple.Notes', launched_at: 2000 },
  { pid: 900, name: 'Safari', app_id: 'com.apple.Safari', launched_at: 3000 },
  { pid: OWN, name: 'Endfield', app_id: 'local.agenticcomplex.companion', launched_at: 4000 },
];
const WINDOWS = [
  { window_id: 640, pid: 702, bounds: { x: 0, y: 25, width: 800, height: 600 }, layer: 0, title: 'notes.txt' },
  { window_id: 77, pid: 800, bounds: { x: 40, y: 60, width: 900, height: 700 }, layer: 0, title: 'Groceries' },
  { window_id: 55, pid: 900, bounds: { x: 0, y: 0, width: 1200, height: 800 }, layer: 0, title: 'Bank' },
  { window_id: 10, pid: OWN, bounds: { x: 0, y: 0, width: 300, height: 300 }, layer: 0, title: 'Endfield' },
];
const TARGET = { pid: 702, window_id: 640 };
const PRESS = { action: 'press', element_id: 'e1' };

/** A helper process with one input watch for all its clients, as the real ones have; the op `watching` reads it. */
const WATCHING_HELPER = String.raw`
let on = false, buffer = '';
const send = (m) => process.stdout.write(JSON.stringify({ v: 1, ...m }) + '\n');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let n = buffer.indexOf('\n'); n !== -1; n = buffer.indexOf('\n')) {
    const { id, op, params } = JSON.parse(buffer.slice(0, n));
    buffer = buffer.slice(n + 1);
    if (op === 'hello') send({ id, ok: true, result: { protocol: 1, platform: 'macos', ops: [], events: [] } });
    else if (op === 'input.watch') { on = params.enabled === true; send({ id, ok: true, result: { watching: on } }); }
    else if (op === 'watching') send({ id, ok: true, result: { watching: on } });
    else if (op === 'shutdown') { send({ id, ok: true, result: {} }); process.exit(0); }
  }
});
process.stdin.on('end', () => process.exit(0));
`;


async function setup(o: { helper?: Record<string, Answer>; plugins?: { read: boolean; act: boolean }; blacklist?: BlacklistRules } = {}) {
  const support = mkdtempSync(join(tmpdir(), 'cc-'));
  const endpoint = controlEndpoint(support, 'mac', process.getuid?.() ?? 0);
  let clock = 1_763_539_200_000;
  const state = { plugins: o.plugins ?? { read: true, act: true }, blacklist: o.blacklist ?? NO_RULES, panel: false };
  const requests: [string, Record<string, unknown>][] = [];
  const logs: string[] = [];
  let lastConn = 0;
  /** agentd's waiting requests by the helper's connection id. */
  const replies = new Map<number, (reply: Reply) => void>();
  let observed = 0, ids = 0;
  let host: ControlHost | null = null;
  /** The host's waits in ms; each moves the fake clock on and then calls `onSleep`. */
  const sleeps: number[] = [];
  const hooks: { onSleep: (ms: number) => void } = { onSleep: () => {} };
  const helper: Record<string, Answer> = {
    'apps.running': ok({ apps: APPS }),
    'windows.list': (p) => ok({ windows: WINDOWS.filter((w) => p.pid === undefined || w.pid === p.pid) }),
    'permissions.status': ok({ accessibility: 'granted', screenRecording: 'granted', microphone: 'denied', automation: 'notDetermined',
      inputMonitoring: 'granted' }),
    'input.watch': (p) => ok({ watching: p.enabled === true }),
    'input.modifiers': () => ok({ shift: false, control: false, meta: false, alt: false }),
    'attention.sample': ok({ ts: 0, front: null, locked: false, secure_input: false }),
    'control.observe': (p) => {
      observed += 1;
      const text = p.include_text === true;
      return ok({ snapshot_id: `o-t-${observed}`, target: { pid: p.pid, app_id: 'com.apple.TextEdit', window_id: p.window_id,
        bounds: WINDOWS[0].bounds, launched_at: 1000 },
      // Against a previous snapshot the window has not changed.
      tree: typeof p.previous === 'string' ? '' : text ? 'e0 window notes.txt\n\te1 text field To = write to a@b.com' : 'e0 window\n\te1 text field',
      mode: typeof p.previous === 'string' ? 'diff' : 'full', lines: 2, truncated: false,
      elements: [
        { element_id: 'e0', role: 'AXWindow', native_role: 'AXWindow', enabled: true, actions: [] },
        { element_id: 'e1', role: 'AXTextField', native_role: 'AXTextField', enabled: true, actions: ['AXPress'],
          bounds: { x: 10, y: 10, width: 100, height: 20 } },
      ],
      focused: 'e1', selected_text: text ? 'a@b.com' : null, pointer: null,
      image_sensitive: false,
      ...(p.include_image === true && { image: { format: 'png', width: 1, height: 1, data: 'iVBORw0=' } }) });
    },
    'control.act': (p) => ok({ effect: p.action === 'set_value' ? 'confirmed' : 'unverifiable' }),
    'control.read': ok({ value: 'hello', title: 'To' }),
    'control.listen': (p) => ok({ endpoint: p.endpoint }),
    // One answer per connection, as JSON on the wire.
    'control.respond': (p) => {
      const reply = replies.get(p.conn as number);
      if (!reply) return err('conn_gone');
      replies.delete(p.conn as number);
      reply(JSON.parse(JSON.stringify(p.response)) as Reply);
      return ok({ sent: true });
    },
    ...o.helper,
  };
  host = new ControlHost({
    helper: {
      request: async (op, params = {}, signal, watcher) => {
        requests.push([op, params]);
        const a = helper[op];
        if (a === undefined) return err('unsupported');
        return typeof a === 'function' ? a(params, signal, watcher) : a;
      },
    },
    endpoint,
    enabled: () => state.plugins,
    blacklist: () => state.blacklist,
    ownPids: () => [OWN],
    panelFocused: () => state.panel,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      hooks.onSleep(ms);
    },
    newId: () => `id-${++ids}`,
    log: (line) => logs.push(line),
  });
  host.helper(true);
  const states: unknown[] = [];
  const phases: string[] = [];
  host.events.subscribe((e: StreamEvent) => states.push(JSON.parse(e.data)));
  host.onState = (s) => phases.push(s.phase);
  await settle(40);

  /** agentd's client (tool_gateway/computer_use.py) through the helper: one JSON request on a new connection, one answer back. */
  const ask = (method: string, params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<Reply> =>
    new Promise((resolve) => {
      lastConn += 1;
      replies.set(lastConn, resolve);
      const request = JSON.parse(JSON.stringify({ id: `r-${method}`, method, params, session_id: 's1', ...extra })) as Record<string, unknown>;
      host!.event('control.request', { conn: lastConn, request });
    });
  const advance = async (ms: number) => {
    clock += ms;
    await settle(40);
  };
  /** A fresh observation's snapshot id. */
  const observe = async (params: Record<string, unknown> = TARGET, extra: Record<string, unknown> = {}) => {
    const r = await ask('desktop_observe', params, extra);
    assert.ok(r.result, JSON.stringify(r));
    return r.result.snapshot_id as string;
  };
  const sent = (op: string) => requests.filter(([o]) => o === op);
  const cleanup = () => {
    void host!.stop();
    rmSync(support, { recursive: true, force: true });
  };
  return { host, ask, advance, observe, sent, requests, states, phases, logs, state, endpoint, helper, cleanup, sleeps, hooks,
    get clock() { return clock; } };
}

test('start: control.listen on the endpoint; the first read of a session that may act starts the input watch', async () => {
  const h = await setup();
  try {
    const listen = h.sent('control.listen')[0][1];
    assert.equal(listen.endpoint, h.endpoint);
    assert.match(listen.token as string, /^[0-9a-f]{64}$/);
    assert.deepEqual(h.sent('input.watch'), []);
    await h.observe();
    await h.observe();
    assert.deepEqual(h.sent('input.watch').map(([, p]) => p), [{ enabled: true }], 'input before its first act is seen');
    await h.ask('desktop_release');
    assert.deepEqual(h.sent('input.watch').map(([, p]) => p), [{ enabled: true }, { enabled: false }]);
  } finally { h.cleanup(); }
});

test('a read whose input watch cannot start is still answered, and asks once', async () => {
  const h = await setup({ helper: { 'input.watch': () => err('permission_denied') } });
  try {
    await h.observe();
    await h.observe();
    assert.equal(h.sent('input.watch').length, 1);
  } finally { h.cleanup(); }
});

test('discovery reads the live switches without asking for permissions, window metadata or an input watch', async () => {
  const h = await setup();
  try {
    const start = h.requests.length;
    const switches = async () => (await h.ask('desktop_status', { switches_only: true })).result;
    assert.deepEqual(await switches(), { enabled: true, reading: true });
    h.state.plugins = { read: true, act: false };
    assert.deepEqual(await switches(), { enabled: false, reading: true });
    assert.equal(h.requests.slice(start).some(([name]) => name !== 'control.respond'), false);
    await h.observe();
    assert.deepEqual(new Set(h.sent('apps.running').map(([, p]) => p.pid)), new Set([TARGET.pid]));
  } finally { h.cleanup(); }
});

test('desktop_status: the switches, whether this session is stopped and the target app\'s windows without titles', async () => {
  const h = await setup();
  try {
    const r = await h.ask('desktop_status', { target: { bundle_id: 'com.apple.TextEdit' } });
    assert.deepEqual(r.result, { enabled: true, reading: true, ax_trusted: true, screen_capture: true, stopped: false,
      input_monitor_ready: false, driver: 'endfield-native-ax-v1',
      actions: ['press', 'set_value', 'type', 'click', 'scroll', 'key', 'right_click', 'double_click', 'drag', 'select', 'insert_text'],
      windows: [{ window_id: 640, pid: 702, bundle_id: 'com.apple.TextEdit', bounds: WINDOWS[0].bounds }] });
    assert.equal((await h.ask('desktop_status', { target: {} })).error?.code, 'target_required');
    assert.equal((await h.ask('desktop_status', { target: { pid: OWN } })).error?.code, 'target_ambiguous');
  } finally { h.cleanup(); }
});

test('desktop_status with screen reading alone reads windows but does not act; with both off it lists none', async () => {
  const h = await setup({ plugins: { read: true, act: false } });
  try {
    const r = await h.ask('desktop_status', { target: { bundle_id: 'com.apple.TextEdit' } });
    assert.deepEqual([r.result?.enabled, r.result?.reading, (r.result?.windows as unknown[]).length], [false, true, 1]);
    h.state.plugins = { read: false, act: false };
    const off = await h.ask('desktop_status', { target: { bundle_id: 'com.apple.TextEdit' } });
    assert.deepEqual([off.result?.enabled, off.result?.reading, 'windows' in off.result!], [false, false, false]);
    assert.equal(h.sent('apps.running').length, 1);
    assert.equal(h.host.state.phase, 'disabled');
  } finally { h.cleanup(); }
});

test('desktop_status lists no blacklisted app and no window whose title is refused', async () => {
  const h = await setup({ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.Notes'], title_patterns: ['^notes\\.txt$'] }) });
  try {
    assert.equal((await h.ask('desktop_status', { target: { bundle_id: 'com.apple.Notes' } })).error?.code, 'blacklisted');
    assert.equal((await h.ask('desktop_status', { target: { pid: 900 } })).error?.code, 'browser_driver_required');
    assert.deepEqual((await h.ask('desktop_status', { target: TARGET })).result?.windows, []);
  } finally { h.cleanup(); }
});

test('with computer use on, observe and act go through at once: no grant is asked and nothing waits for the user', async () => {
  const h = await setup();
  try {
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true, include_image: true });
    assert.equal(r.result?.snapshot_id, 'o-t-1');
    assert.deepEqual(h.sent('control.observe')[0][1], { pid: 702, window_id: 640, lifetime_ms: 60_000, include_text: true, include_image: true });
    assert.equal(r.result?.tree, 'e0 window notes.txt\n\te1 text field To = write to [邮箱已遮蔽]');
    assert.equal(r.result?.selected_text, '[邮箱已遮蔽]');
    assert.deepEqual(r.result?.image, { mime_type: 'image/png', data: 'iVBORw0=' });
    assert.equal(r.result?.expires_in_s, 60);
    assert.deepEqual(r.result?.target, { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, process_generation: 1000,
      bounds: WINDOWS[0].bounds });
    const act = await h.ask('desktop_act', { snapshot_id: 'o-t-1', action: 'set_value', element_id: 'e1', text: 'hi' });
    assert.deepEqual([act.result?.effect, act.result?.verified], ['confirmed', true]);
    assert.deepEqual(h.sent('control.act')[0][1], { snapshot_id: 'o-t-1', action: 'set_value', element_id: 'e1', text: 'hi' });
    assert.deepEqual(h.sent('permissions.request'), []);
    assert.ok(!h.phases.includes('waitingPermission'), h.phases.join());
    assert.deepEqual(h.states.at(-1), { granted: ['observation', 'text', 'image', 'control'], active: false });
  } finally { h.cleanup(); }
});

test('a request that still carries wait_for_permission is answered at once like any other', async () => {
  const h = await setup();
  try {
    assert.equal(await h.observe(TARGET, { wait_for_permission: true }), 'o-t-1');
  } finally { h.cleanup(); }
});

test('screen reading alone: observe and verify go through, an act is refused as off and names where to turn it on', async () => {
  const h = await setup({ plugins: { read: true, act: false } });
  try {
    const id = await h.observe({ ...TARGET, include_text: true });
    assert.deepEqual((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_value: 'hello' })).result,
      { effect: 'confirmed', verified: true, value: 'hello', title: 'To' });
    const act = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.deepEqual(act.error, { code: 'disabled', message: '「电脑操作」未开启，无法代为执行操作：请在「功能」页开启「电脑操作」', retryable: false,
      dispatched: false });
    assert.deepEqual([h.sent('control.act'), h.sent('input.watch')], [[], []]);
    assert.deepEqual(h.states.at(-1), { granted: ['observation', 'text', 'image'], active: false });
  } finally { h.cleanup(); }
});

test('both off: nothing is read or done, the refusal names where to turn either on, and no panel or grant is offered', async () => {
  const h = await setup({ plugins: { read: false, act: false } });
  try {
    const r = await h.ask('desktop_observe', TARGET);
    assert.deepEqual(r.error, { code: 'disabled', message: '「屏幕识读」与「电脑操作」均未开启：请在「功能」页开启其中至少一项', retryable: false });
    assert.equal((await h.ask('desktop_act', { snapshot_id: 'o-t-1', ...PRESS })).error?.code, 'disabled');
    assert.equal((await h.ask('desktop_verify', { snapshot_id: 'o-t-1', element_id: 'e1' })).error?.code, 'disabled');
    assert.deepEqual([h.sent('apps.running'), h.sent('control.observe'), h.sent('permissions.request')], [[], [], []]);
    assert.ok(!h.phases.includes('waitingPermission'), h.phases.join());
  } finally { h.cleanup(); }
});

for (const [lng, read, act] of [
  ['en', 'Read My Screen and Computer Control are both off. Turn on either one in Features',
    'Computer Control is off, so nothing can be done for you. Turn on Computer Control in Features'],
  ['ja', '画面読み取りとPC操作がどちらもオフです。「機能」でどちらかをオンにしてください',
    'PC操作がオフのため代わりに操作できません。「機能」で「PC操作」をオンにしてください'],
] as const) {
  test(`the refusals of a feature that is off in ${lng}`, async () => {
    await i18n.changeLanguage(lng);
    const h = await setup({ plugins: { read: false, act: false } });
    try {
      await h.ask('desktop_observe', TARGET);
      assert.deepEqual([h.host.state.phase, h.host.state.action], ['failed', read]);
      h.state.plugins = { read: true, act: false };
      const id = await h.observe();
      await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      assert.deepEqual([h.host.state.phase, h.host.state.action], ['failed', act]);
    } finally {
      h.cleanup();
      await i18n.changeLanguage('zh-Hans');
    }
  });
}

test('images from an incomplete or sensitive control read cannot reach the model', async () => {
  const h = await setup();
  try {
    for (const sensitive of [true, undefined]) {
      h.helper['control.observe'] = () => ok({ snapshot_id: 'blocked', image_sensitive: sensitive,
        image: { format: 'png', data: 'synthetic-private-pixels' } });
      const result = await h.ask('desktop_observe', { ...TARGET, include_image: true });
      assert.equal(result.error?.code, 'secure_input');
      assert.ok(!JSON.stringify(result).includes('synthetic-private-pixels'));
    }
  } finally { h.cleanup(); }
});

test('an image forwards PNG or JPEG mime_type from the helper', async () => {
  const h = await setup();
  try {
    h.helper['control.observe'] = (p) => ok({ snapshot_id: 'o-t-jpeg', target: { pid: p.pid, app_id: 'com.apple.TextEdit',
      window_id: p.window_id, bounds: WINDOWS[0].bounds, launched_at: 1000 }, tree: '', mode: 'full', lines: 0, truncated: false, elements: [],
      image_sensitive: false,
      ...(p.include_image === true && { image: { format: 'jpeg', width: 1, height: 1, data: '/9j/4AAQ' } }) });
    const jpg = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.deepEqual(jpg.result?.image, { mime_type: 'image/jpeg', data: '/9j/4AAQ' });
  } finally { h.cleanup(); }
});

test('observe passes the last live snapshot as previous and returns the helper\'s tree fields as they came', async () => {
  const h = await setup();
  try {
    const first = await h.observe();
    const r = await h.ask('desktop_observe', TARGET);
    assert.deepEqual(h.sent('control.observe')[1][1], { pid: 702, window_id: 640, lifetime_ms: 60_000, include_text: false, include_image: false, previous: first });
    assert.deepEqual(r.result, { snapshot_id: 'o-t-2', target: { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640,
      process_generation: 1000, bounds: WINDOWS[0].bounds }, tree: '', mode: 'diff', lines: 2, truncated: false,
    elements: [{ element_id: 'e0', role: 'AXWindow', enabled: true, actions: [] },
      { element_id: 'e1', role: 'AXTextField', enabled: true, bounds: { x: 10, y: 10, width: 100, height: 20 }, actions: ['AXPress'] }],
    focused: 'e1', selected_text: null, pointer: null, expires_in_s: 60, user_inputs: 0 });
    await h.advance(60_000);
    await h.ask('desktop_observe', TARGET);
    assert.equal('previous' in h.sent('control.observe')[2][1], false, 'an expired snapshot is not a base for a diff');
  } finally { h.cleanup(); }
});

test('observe with fresh: the whole tree, not a diff against the session\'s last read, and a base for the next', async () => {
  const h = await setup();
  try {
    await h.observe();
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true, fresh: true });
    assert.deepEqual(h.sent('control.observe')[1][1], { pid: 702, window_id: 640, lifetime_ms: 60_000, include_text: true, include_image: false });
    assert.deepEqual([r.result?.mode, r.result?.tree], ['full', 'e0 window notes.txt\n\te1 text field To = write to [邮箱已遮蔽]']);
    await h.ask('desktop_observe', { ...TARGET, include_text: true });
    assert.equal(h.sent('control.observe')[2][1].previous, r.result?.snapshot_id);
  } finally { h.cleanup(); }
});

test('observe: user_inputs counts the user\'s keys, clicks and scrolls while the input watch is on, and is null while it is off', async () => {
  const h = await setup();
  try {
    assert.equal((await h.ask('desktop_observe', TARGET)).result?.user_inputs, 0);
    for (const kind of ['mouse_down', 'mouse_up', 'key_down']) h.host.event('input.activity', { kind });
    await h.advance(0);
    assert.equal((await h.ask('desktop_observe', TARGET)).result?.user_inputs, 2, 'a mouse_up is no input of its own');
  } finally { h.cleanup(); }
  const reading = await setup({ plugins: { read: true, act: false } });
  try {
    assert.equal((await reading.ask('desktop_observe', TARGET)).result?.user_inputs, null);
    assert.deepEqual(reading.sent('input.watch'), []);
  } finally { reading.cleanup(); }
  const denied = await setup({ helper: { 'input.watch': () => err('permission_denied') } });
  try {
    const r = await denied.ask('desktop_observe', { ...TARGET, watch_input: true });
    assert.deepEqual([r.result?.snapshot_id, r.result?.user_inputs], ['o-t-1', null]);
  } finally { denied.cleanup(); }
});

test('observe with watch_input: a session that only reads watches the user\'s input until agentd releases it', async () => {
  const h = await setup({ plugins: { read: true, act: false } });
  try {
    assert.equal((await h.ask('desktop_observe', { ...TARGET, watch_input: true })).result?.user_inputs, 0);
    assert.deepEqual(h.sent('input.watch').map(([, p]) => p), [{ enabled: true }]);
    h.host.event('input.activity', { kind: 'scroll' });
    await h.advance(0);
    assert.equal((await h.ask('desktop_observe', { ...TARGET, watch_input: true })).result?.user_inputs, 1);
    assert.equal(h.sent('input.watch').length, 1);
    assert.deepEqual((await h.ask('desktop_release')).result, { released: true });
    assert.deepEqual(h.sent('input.watch').map(([, p]) => p), [{ enabled: true }, { enabled: false }]);
  } finally { h.cleanup(); }
});

test('act: past the old 20 acts and 120 s the acts still go through, each on a fresh observation', async () => {
  const h = await setup();
  try {
    for (let i = 0; i < 25; i += 1) {
      const id = await h.observe();
      const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      assert.match(r.result?.action_id as string, /^id-\d+$/, JSON.stringify(r));
      assert.deepEqual([r.result?.effect, r.result?.verified, r.result?.target], ['unverifiable', false,
        { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, process_generation: 1000, bounds: WINDOWS[0].bounds }]);
      await h.advance(6_000);
    }
    assert.equal(h.sent('control.act').length, 25);
    assert.deepEqual(h.sent('control.act')[0][1], { snapshot_id: 'o-t-1', action: 'press', element_id: 'e1' });
  } finally { h.cleanup(); }
});

test('act: an old snapshot is stale after an action, and the next act goes on the snapshot the act returned', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    const first = await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 10, y: 10 });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 10, y: 10 })).error?.code, 'stale_snapshot');
    const next = first.result?.snapshot_id as string;
    assert.ok((await h.ask('desktop_act', { snapshot_id: next, action: 'click', x: 10, y: 10 })).result);
    assert.equal(h.sent('control.act').length, 2);
  } finally { h.cleanup(); }
});

/** A `control.observe` that answers `trees` in turn (the last one again once they run out), each as a diff, or whole when
 *  `truncated`. */
const scripted = (trees: string[], truncated = false) => {
  let n = 0;
  return (p: Record<string, unknown>) => {
    n += 1;
    return ok({ snapshot_id: `o-s-${n}`, target: { pid: p.pid, app_id: 'com.apple.TextEdit', window_id: p.window_id, bounds: WINDOWS[0].bounds,
      launched_at: 1000 }, tree: trees[Math.min(n, trees.length) - 1], mode: typeof p.previous === 'string' && !truncated ? 'diff' : 'full',
    lines: 3, truncated, elements: [{ element_id: '2', role: 'AXButton', native_role: 'AXButton', enabled: true, actions: ['AXPress'] }],
    focused: '2', selected_text: null, pointer: null });
  };
};

test('act: the window is read again until two reads in a row match; the act returns the diff against the snapshot acted on', async () => {
  const h = await setup();
  try {
    const id = await h.observe({ ...TARGET, include_text: true });
    h.helper['control.observe'] = scripted(['~1 text field To, Value: a', '~1 text field To, Value: ab', '~1 text field To, Value: ab']);
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'set_value', element_id: 'e1', text: 'ab' });
    // Reads at 0, 300 and 600 ms: the second and the third match.
    assert.deepEqual(h.sleeps, [300, 300]);
    const reads = h.sent('control.observe').slice(1).map(([, p]) => p);
    assert.deepEqual(reads, Array(3).fill({ pid: 702, window_id: 640, lifetime_ms: 60_000, include_text: true, include_image: false, previous: id }));
    assert.deepEqual(r.result, { action_id: r.result?.action_id, effect: 'confirmed', verified: true, snapshot_id: 'o-s-3',
      target: { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, process_generation: 1000, bounds: WINDOWS[0].bounds },
      tree: '~1 text field To, Value: ab', mode: 'diff', lines: 3, truncated: false,
      elements: [{ element_id: '2', role: 'AXButton', enabled: true, actions: ['AXPress'] }],
      focused: '2', selected_text: null, pointer: null, expires_in_s: 60 });
    assert.equal('requires_fresh_observation' in r.result!, false);
    // The returned snapshot is the live one: an act on it needs no observation first.
    assert.ok((await h.ask('desktop_act', { snapshot_id: 'o-s-3', action: 'press', element_id: '2' })).result);
  } finally { h.cleanup(); }
});

test('a held Shift cannot change live Save into Save As, and no key state crosses the control bridge', async () => {
  const h = await setup({ helper: { 'input.modifiers': ok({ shift: true, control: false, meta: false, alt: false }) } });
  try {
    const id = await h.observe({ ...TARGET, streaming: true });
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 's', modifiers: ['cmd'] });
    assert.equal(r.error?.code, 'user_paused');
    assert.equal(JSON.stringify(r).includes('shift'), false);
    assert.deepEqual(h.sent('control.act'), []);
  } finally { await h.host.stop(); }
});

test('a live writer excludes another session until release, without blocking its new reads', async () => {
  const h = await setup(), other = { session_id: 'second' };
  try {
    const first = await h.observe({ ...TARGET, streaming: true });
    const sent = await h.ask('desktop_act', { snapshot_id: first, ...PRESS });
    assert.ok(sent.result?.action_id);
    assert.equal(h.sent('control.act')[0][1].action_id, sent.result?.action_id);
    const second = await h.observe({ ...TARGET, streaming: true }, other);
    assert.equal((await h.ask('desktop_act', { snapshot_id: second, ...PRESS }, other)).error?.code, 'desktop_busy');
    assert.equal(h.sent('control.act').length, 1);
    await h.ask('desktop_release');
    const fresh = await h.observe({ ...TARGET, streaming: true }, other);
    assert.ok((await h.ask('desktop_act', { snapshot_id: fresh, ...PRESS }, other)).result?.action_id);
    assert.equal(h.sent('control.act').length, 2);
  } finally { await h.host.stop(); }
});

test('streaming: an AX timeout during save readback preserves the dispatch but never allows replay', async () => {
  const h = await setup();
  try {
    const id = await h.observe({ ...TARGET, include_text: true, fresh: true, streaming: true });
    h.helper['control.observe'] = err('ax_timeout');
    const save = { snapshot_id: id, action: 'key', key: 's', modifiers: ['cmd'] };
    const r = await h.ask('desktop_act', save);
    assert.equal(r.result?.readback_pending, true);
    assert.ok(r.result?.action_id);
    assert.equal(r.result?.verified, false);
    assert.equal(r.result?.snapshot_id, undefined);
    assert.deepEqual(h.sleeps, []);
    assert.equal((await h.ask('desktop_act', save)).error?.code, 'stale_snapshot');
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('streaming: the window not found again in the readback keeps a press that went out, and never allows replay', async () => {
  const h = await setup();
  try {
    const id = await h.observe({ ...TARGET, fresh: true, streaming: true });
    const act = h.helper['control.act'];
    h.helper['control.act'] = (p, signal, watcher) => {
      h.helper['windows.list'] = ok({ windows: [] });
      return typeof act === 'function' ? act(p, signal, watcher) : act;
    };
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.equal(r.error, undefined);
    assert.equal(r.result?.readback_pending, true);
    assert.ok(r.result?.action_id);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('streaming: one nudge requires a new observation after quiet, even between steps', async () => {
  const h = await setup();
  try {
    const request = { ...TARGET, streaming: true, fresh: true, include_text: true };
    const before = (await h.ask('desktop_observe', request)).result!;
    h.host.event('input.activity', { kind: 'move', motion: 'nudge' });
    const fresh = (await h.ask('desktop_observe', request)).result!;
    assert.deepEqual(h.sleeps, [180]);
    assert.equal(fresh.user_inputs, before.user_inputs);
    assert.equal((await h.ask('desktop_act', { snapshot_id: before.snapshot_id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.ok((await h.ask('desktop_act', { snapshot_id: fresh.snapshot_id, ...PRESS })).result?.action_id);
    h.host.event('input.activity', { kind: 'move', motion: 'nudge' });
    const next = (await h.ask('desktop_observe', request)).result!;
    assert.deepEqual(h.sleeps, [180, 180]);
    assert.equal(next.user_inputs, before.user_inputs);
    assert.ok((await h.ask('desktop_act', { snapshot_id: next.snapshot_id, ...PRESS })).result?.action_id);
    h.host.event('input.activity', { kind: 'scroll' });
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(request), ...PRESS })).error?.code, 'user_paused');
    assert.equal(h.sent('control.act').length, 2);
  } finally { h.cleanup(); }
});

test('only a confirmed pre-dispatch nudge permits re-observation, never a drag or fast first movement', async () => {
  for (const motion of ['nudge', 'continuous', 'drag', undefined]) {
    const h = await setup();
    try {
      const id = await h.observe({ ...TARGET, streaming: true });
      h.host.event('input.activity', { kind: 'move', motion });
      const attempt = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      assert.equal(attempt.error?.code, motion === 'nudge' ? 'pointer_moved' : 'user_paused');
      if (motion === 'nudge') {
        assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
      }
      assert.equal(h.sent('control.act').length, 0);
    } finally { h.cleanup(); }
  }
});

test('streaming: a mouse move stops the current snapshot and cannot shorten the keyboard quiet time', async () => {
  const h = await setup();
  try {
    const id = await h.observe({ ...TARGET, streaming: true });
    h.host.event('input.activity', { kind: 'key' });
    h.host.event('input.activity', { kind: 'move', motion: 'nudge' });
    await h.advance(200);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'user_paused');
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).error?.code, 'user_paused');
    await h.advance(400);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('act: a change elsewhere in the window cannot confirm the effect', async () => {
  const h = await setup();
  try {
    const id = await h.observe({ ...TARGET, include_text: true });
    h.helper['control.observe'] = scripted(['~\t\t19 static text clock, Value: 12:40']);
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.deepEqual([r.result?.effect, r.result?.verified, r.result?.tree], ['unverifiable', false, '~\t\t19 static text clock, Value: 12:40']);
  } finally { h.cleanup(); }
});

test('act: without a change in the window or the helper\'s confirmation the effect is unverifiable', async () => {
  const h = await setup();
  try {
    let id = await h.observe();
    h.helper['control.observe'] = scripted(['']);
    let r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.deepEqual([r.result?.effect, r.result?.verified, r.result?.mode], ['unverifiable', false, 'diff']);
    await h.advance(1000);
    // A truncated window is read back whole: no diff tells whether it changed.
    h.helper['control.observe'] = scripted(['e0 window\n\te1 text field'], true);
    id = await h.observe();
    r = await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: '2' });
    assert.deepEqual([r.result?.effect, r.result?.mode], ['unverifiable', 'full']);
  } finally { h.cleanup(); }
});

test('act: a window that keeps changing is answered at SETTLE_MAX_MS', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['control.observe'] = scripted(['~1 text 1', '~1 text 2', '~1 text 3', '~1 text 4', '~1 text 5', '~1 text 6', '~1 text 7']);
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.deepEqual(h.sleeps, [300, 300, 300, 100]);
    assert.equal(r.result?.tree, '~1 text 5');
  } finally { h.cleanup(); }
});

for (const [name, line] of [['a progress indicator', '+3 progress indicator'], ['a busy indicator', '~\t3 busy indicator Loading']]) {
  test(`act: ${name} in the last read keeps the wait going up to SETTLE_BUSY_MAX_MS, and ends once it is gone`, async () => {
    const h = await setup();
    try {
      let id = await h.observe();
      h.helper['control.observe'] = scripted([line]);
      await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      assert.equal(h.sleeps.reduce((a, b) => a + b, 0), 5000);
      h.sleeps.length = 0;
      await h.advance(1000);
      id = await h.observe();
      h.helper['control.observe'] = scripted([line, line, '~1 text done', '~1 text done']);
      assert.ok((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: '2' })).result);
      assert.deepEqual(h.sleeps, [300, 300, 300]);
    } finally { h.cleanup(); }
  });
}

test('act: an indicator that went away is not busy', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['control.observe'] = scripted(['-3 progress indicator']);
    await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.deepEqual(h.sleeps, [300]);
  } finally { h.cleanup(); }
});

test('act: Stop while the window settles ends it at once as stopped', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['control.observe'] = scripted(['~1 text 1', '~1 text 2', '~1 text 3']);
    h.hooks.onSleep = () => void h.host.stopControl();
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.equal(r.error?.code, 'stopped');
    assert.equal(h.sent('control.observe').length, 2, 'no read after the Stop');
  } finally { h.cleanup(); }
});

test('act: the user\'s own input while the window settles ends the wait; the act says so and gives no snapshot', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['control.observe'] = scripted(['~1 text 1', '~1 text 2', '~1 text 3']);
    h.hooks.onSleep = () => h.host.event('input.activity', { kind: 'key' });
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.deepEqual(r.result, { action_id: r.result?.action_id, effect: 'unverifiable', verified: false, user_acted: true,
      target: { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, process_generation: 1000, bounds: WINDOWS[0].bounds } });
    assert.equal(h.sent('control.observe').length, 2);
  } finally { h.cleanup(); }
});

test('act: an app that does not answer the read right after the act (a context menu opening) is read again until it does', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    const menu = scripted(['+5 menu', '+5 menu']);
    let reads = 0;
    h.helper['control.observe'] = (p) => (++reads === 1 ? err('ax_timeout') : menu(p));
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'right_click', x: 10, y: 10 });
    assert.deepEqual([r.result?.effect, r.result?.tree, r.result?.snapshot_id], ['unverifiable', '+5 menu', 'o-s-2']);
    assert.deepEqual(h.sleeps, [300, 300]);
    h.sleeps.length = 0;
    await h.advance(300);
    // One that never answers is waited for as a busy window, then the act fails.
    h.helper['control.observe'] = err('ax_timeout');
    assert.equal((await h.ask('desktop_act', { snapshot_id: 'o-s-2', action: 'right_click', x: 10, y: 10 })).error?.code, 'native_error');
    assert.equal(h.sleeps.reduce((a, b) => a + b, 0), 5000);
  } finally { h.cleanup(); }
});

test('observe: an app that does not answer in time is read once more after the helper reads it again', async () => {
  const h = await setup();
  try {
    const tree = scripted(['window']);
    let reads = 0;
    h.helper['control.observe'] = (p) => (++reads === 1 ? err('ax_timeout') : tree(p));
    assert.equal(await h.observe(), 'o-s-1');
    assert.deepEqual([reads, h.sleeps], [2, [2200]]);
    // One that still does not answer fails that read.
    h.sleeps.length = 0;
    h.helper['control.observe'] = err('ax_timeout');
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'native_error');
    assert.deepEqual(h.sleeps, [2200]);
  } finally { h.cleanup(); }
});

test('act: a window gone while it settles is target_changed', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['control.observe'] = scripted(['~1 text 1', '~1 text 2']);
    h.hooks.onSleep = () => { h.helper['windows.list'] = ok({ windows: [] }); };
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'target_changed');
  } finally { h.cleanup(); }
});

test('act: within USER_QUIET_MS of the user\'s last key, click or scroll nothing is sent and the act is user_paused', async () => {
  const h = await setup();
  try {
    const first = await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS });
    assert.ok(first.result);
    h.host.event('input.activity', { kind: 'scroll' });
    await h.advance(500);
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).error?.code, 'user_paused');
    assert.equal(h.sent('control.act').length, 1);
    await h.advance(300);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
    assert.equal(h.sent('control.act').length, 2);
  } finally { h.cleanup(); }
});

/** A setup whose helper records the fake clock at each control.observe and control.act; the keyboard focus is in `focus`. */
async function timed(focus: HelperAnswer = ok({ focus: null, app_pid: TARGET.pid })) {
  const h = await setup({ helper: { 'ax.focused': focus } });
  const observeAt: number[] = [], actAt: number[] = [];
  const read = h.helper['control.observe'] as (p: Record<string, unknown>) => HelperAnswer;
  h.helper['control.observe'] = (p) => { observeAt.push(h.clock); return read(p); };
  h.helper['control.act'] = () => { actAt.push(h.clock); return ok({ effect: 'unverifiable' }); };
  return { h, observeAt, actAt };
}

test('an accessibility press after the user typed in this app waits USER_QUIET_MS.key, goes on a read taken after, and own keys in flight do not stop it', async () => {
  const { h, actAt } = await timed();
  try {
    const id = await h.observe();
    const typed = h.clock, reads = h.sent('control.observe').length;
    h.host.event('input.activity', { kind: 'key', own: true });
    const act = h.helper['control.act'] as () => HelperAnswer;
    h.helper['control.act'] = () => {
      h.host.event('input.activity', { kind: 'key', own: true });
      return act();
    };
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.equal(r.result?.effect, 'unverifiable', JSON.stringify(r));
    assert.equal(r.result?.user_acted, undefined);
    assert.ok(actAt[0] >= typed + 600, `${actAt[0] - typed}`);
    assert.deepEqual(h.sent('control.act')[0][1], { snapshot_id: `o-t-${reads + 1}`, ...PRESS });
    assert.ok(!h.logs.some((l) => l.includes('user input')), h.logs.join('\n'));
  } finally { h.cleanup(); }
});

test('a key press after the user typed in this app waits USER_QUIET_MS.key without own keys, reads the window again and goes on that read', async () => {
  const { h, observeAt, actAt } = await timed();
  try {
    const id = await h.observe();
    const typed = h.clock;
    h.host.event('input.activity', { kind: 'key', own: true });
    const reads = h.sent('control.observe').length;
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 's', modifiers: ['cmd'], element_id: 'e1' });
    assert.equal(r.result?.effect, 'unverifiable', JSON.stringify(r));
    assert.ok(actAt[0] >= typed + 600, `${actAt[0] - typed}`);
    assert.ok(observeAt[reads] >= typed + 600 && observeAt[reads] <= actAt[0], 'the read again comes after the quiet, before the act');
    assert.equal(h.sent('control.observe')[reads][1].previous, id, 'the window unchanged since the act\'s own read');
    const fresh = `o-t-${reads + 1}`;
    assert.deepEqual(h.sent('control.act')[0][1], { snapshot_id: fresh, action: 'key', key: 's', modifiers: ['cmd'], element_id: 'e1' });
    assert.ok(h.sent('ax.focused').length > 0);
  } finally { h.cleanup(); }
});

test('own clicks, scrolls and moves delay no act; input outside this app still pauses it', async () => {
  const { h, actAt } = await timed();
  try {
    const id = await h.observe();
    const at = h.clock;
    for (const kind of ['mouse_down', 'mouse_up', 'scroll', 'move']) h.host.event('input.activity', { kind, own: true });
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'insert_text', text: 'bread' });
    assert.ok(r.result, JSON.stringify(r));
    assert.deepEqual([actAt, h.sent('control.act')[0][1].snapshot_id], [[at], id]);
    h.host.event('input.activity', { kind: 'key', own: false });
    await h.advance(500);
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'key', key: 'return' })).error?.code, 'user_paused');
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('a typed act that waited for the user\'s typing finds the keyboard focus still in this app: foreground_required, nothing sent', async () => {
  for (const focus of [ok({ focus: null, app_pid: OWN }), ok({ focus: { pid: OWN, role: 'AXTextArea', frame: { x: 0, y: 0, width: 9, height: 9 }, editable: true } })]) {
    const { h } = await timed(focus);
    try {
      for (const ask of [{ action: 'key', key: 'return' }, { action: 'insert_text', text: 'bread' }]) {
        h.host.event('input.activity', { kind: 'key', own: true });
        const r = await h.ask('desktop_act', { snapshot_id: await h.observe(), ...ask });
        assert.equal(r.error?.code, 'foreground_required', JSON.stringify(r));
      }
      assert.equal(h.sent('control.act').length, 0);
    } finally { h.cleanup(); }
  }
});

test('a typed act that waited for the user\'s typing finds another control focused than the one it was read with: stale_snapshot, nothing sent', async () => {
  const { h } = await timed();
  try {
    const id = await h.observe();
    const read = h.helper['control.observe'] as (p: Record<string, unknown>) => HelperAnswer;
    h.helper['control.observe'] = (p) => {
      const r = read(p) as { ok: true; result: Record<string, unknown> };
      return ok({ ...r.result, focused: 'e2' });
    };
    h.host.event('input.activity', { kind: 'key', own: true });
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'insert_text', text: 'bread' });
    assert.equal(r.error?.code, 'stale_snapshot', JSON.stringify(r));
    assert.equal(h.sent('control.act').length, 0);
  } finally { h.cleanup(); }
});

/** The collaboration bar holds the focus until the fake clock reaches `until`. */
const barUntil = (h: Awaited<ReturnType<typeof setup>>, until: number) => {
  h.state.panel = true;
  h.hooks.onSleep = () => { if (h.clock >= until) h.state.panel = false; };
};

test('a key press while the collaboration bar holds the focus waits for the focus to come back, reads again and goes', async () => {
  const { h, observeAt, actAt } = await timed();
  try {
    const id = await h.observe();
    const back = h.clock + 900, reads = h.sent('control.observe').length;
    barUntil(h, back);
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 'return' });
    assert.equal(r.result?.effect, 'unverifiable', JSON.stringify(r));
    assert.ok(actAt[0] >= back && observeAt[reads] >= back && observeAt[reads] <= actAt[0], `${actAt[0] - back}`);
    assert.equal(h.sent('control.act')[0][1].snapshot_id, `o-t-${reads + 1}`);
    assert.equal(h.sent('ax.focused').length, 1);
  } finally { h.cleanup(); }
});

test('a pointer step while the bar holds the focus is refused at once as user_typing; a press waits for the bar and goes', async () => {
  const { h, actAt } = await timed();
  try {
    const back = h.clock + 900;
    const pressed = await h.observe();
    barUntil(h, back);
    assert.ok((await h.ask('desktop_act', { snapshot_id: pressed, ...PRESS })).result);
    assert.ok(actAt[0] >= back, `${actAt[0] - back}`);
    h.hooks.onSleep = () => {};
    h.state.panel = true;
    // A position read before a wait may no longer hold what it held, so a pointer step does not wait.
    for (const click of [{ action: 'click', x: 20, y: 20 }, { action: 'double_click', x: 20, y: 20 }, { action: 'right_click', x: 20, y: 20 },
      { action: 'drag', x: 20, y: 20, to_x: 60, to_y: 20 }, { action: 'scroll', x: 20, y: 20, delta_y: 3 }]) {
      const id = await h.observe(), start = h.clock;
      const r = await h.ask('desktop_act', { snapshot_id: id, ...click });
      assert.deepEqual([r.error?.code, r.error?.dispatched, h.clock - start], ['user_typing', false, 0], click.action + JSON.stringify(r));
    }
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('the user goes back to the bar while the target is read again: user_typing, nothing sent', async () => {
  const { h } = await timed();
  try {
    const id = await h.observe();
    barUntil(h, h.clock + 600);
    const read = h.helper['control.observe'] as (p: Record<string, unknown>) => HelperAnswer;
    h.helper['control.observe'] = (p) => { h.hooks.onSleep = () => {}; h.state.panel = true; return read(p); };
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 'return' });
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['user_typing', false], JSON.stringify(r));
    assert.equal(h.sent('control.act').length, 0);
  } finally { h.cleanup(); }
});

test('own keys that keep coming after the bar gave the focus back end at the same budget', async () => {
  const { h } = await timed();
  try {
    const id = await h.observe(), start = h.clock;
    h.hooks.onSleep = () => h.host.event('input.activity', { kind: 'key', own: true });
    h.host.event('input.activity', { kind: 'key', own: true });
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'insert_text', text: 'bread' });
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['user_typing', false], JSON.stringify(r));
    assert.ok(h.clock - start <= 2500, `${h.clock - start}`);
    assert.equal(h.sent('control.act').length, 0);
  } finally { h.cleanup(); }
});

test('the wait ends at its budget with user_typing and nothing sent', async () => {
  for (const ask of [{ action: 'insert_text', text: 'bread' }, { action: 'key', key: 'return' }]) {
    const { h } = await timed();
    try {
      const id = await h.observe(), start = h.clock;
      h.state.panel = true;
      const r = await h.ask('desktop_act', { snapshot_id: id, ...ask });
      assert.deepEqual([r.error?.code, r.error?.dispatched], ['user_typing', false], JSON.stringify(r));
      // agentd gives the whole act 5 s: the wait leaves half of it for the read, the act and the read-back.
      assert.ok(h.clock - start >= 2000 && h.clock - start <= 2500, `${h.clock - start}`);
      assert.equal(h.sent('control.act').length, 0);
      assert.notEqual(h.host.state.phase, 'failed');
    } finally { h.cleanup(); }
  }
});

test('a held Shift while the bar has the focus waits instead of user_paused', async () => {
  const { h, actAt } = await timed();
  try {
    let shift = true;
    h.helper['input.modifiers'] = () => ok({ shift, control: false, meta: false, alt: false });
    const id = await h.observe({ ...TARGET, streaming: true });
    const back = h.clock + 600, up = h.clock + 1200;
    h.state.panel = true;
    h.hooks.onSleep = () => {
      if (h.clock >= back) h.state.panel = false;
      if (h.clock >= up) shift = false;
    };
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 's', modifiers: ['cmd'] });
    assert.ok(r.result?.action_id, JSON.stringify(r));
    assert.ok(actAt[0] >= up, `${actAt[0] - up}`);
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('computer use turned off while a typed act waits for the user\'s typing: nothing is sent, the refusal is the one for act off', async () => {
  const { h } = await timed();
  try {
    const id = await h.observe();
    h.host.event('input.activity', { kind: 'key', own: true });
    h.hooks.onSleep = () => { h.state.plugins = { read: true, act: false }; };
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'insert_text', text: 'bread' });
    assert.equal(h.sent('control.act').length, 0);
    const off = await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'insert_text', text: 'bread' });
    assert.deepEqual(r.error, off.error);
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['disabled', false]);
  } finally { h.cleanup(); }
});

test('the bar takes the focus or the user types in it while the held keys are read: user_typing, nothing sent', async () => {
  for (const meanwhile of ['bar', 'key']) {
    const { h } = await timed();
    try {
      const id = await h.observe({ ...TARGET, streaming: true });
      h.helper['input.modifiers'] = () => {
        if (meanwhile === 'bar') h.state.panel = true;
        else h.host.event('input.activity', { kind: 'key', own: true });
        return ok({ shift: false, control: false, meta: false, alt: false });
      };
      const r = await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 'return' });
      assert.deepEqual([r.error?.code, r.error?.dispatched], ['user_typing', false], meanwhile + JSON.stringify(r));
      assert.equal(h.sent('control.act').length, 0);
    } finally { h.cleanup(); }
  }
});

test('an act whose checks outlast agentd\'s wait for it is not sent', async () => {
  const { h } = await timed();
  try {
    const id = await h.observe();
    h.host.event('input.activity', { kind: 'key', own: true });
    const read = h.helper['control.observe'] as (p: Record<string, unknown>) => HelperAnswer;
    h.helper['control.observe'] = async (p) => {
      h.helper['control.observe'] = read;
      await h.advance(5000);
      return read(p);
    };
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'insert_text', text: 'bread' });
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['user_typing', false], JSON.stringify(r));
    assert.equal(h.sent('control.act').length, 0);
  } finally { h.cleanup(); }
});

test('a window that changed while a typed act waited for the user\'s typing: stale_snapshot, nothing sent', async () => {
  const { h } = await timed();
  try {
    const id = await h.observe();
    const read = h.helper['control.observe'] as (p: Record<string, unknown>) => HelperAnswer;
    // The lines moved: the act's element number now names another control.
    h.helper['control.observe'] = (p) => {
      const r = read(p) as { ok: true; result: Record<string, unknown> };
      return ok({ ...r.result, mode: 'diff', tree: '+\te1 button Delete' });
    };
    h.host.event('input.activity', { kind: 'key', own: true });
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 'return', element_id: 'e1' });
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['stale_snapshot', false], JSON.stringify(r));
    assert.equal(h.sent('control.act').length, 0);
  } finally { h.cleanup(); }
});

test('the read a typed act took after the user\'s typing is never the base of the caller\'s next diff', async () => {
  const { h } = await timed(ok({ focus: null, app_pid: OWN }));
  try {
    h.host.event('input.activity', { kind: 'key', own: true });
    const refused = await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'key', key: 'return' });
    assert.equal(refused.error?.code, 'foreground_required');
    const next = await h.ask('desktop_observe', TARGET);
    assert.equal(next.result?.mode, 'full');
    assert.equal(h.sent('control.observe').at(-1)![1].previous, undefined);
    h.helper['ax.focused'] = ok({ focus: null, app_pid: TARGET.pid });
    h.host.event('input.activity', { kind: 'key', own: true });
    const done = await h.ask('desktop_act', { snapshot_id: next.result?.snapshot_id, action: 'key', key: 'return' });
    assert.equal(done.result?.mode, 'full', JSON.stringify(done));
    assert.equal(h.sent('control.observe').at(-1)![1].previous, undefined);
  } finally { h.cleanup(); }
});

test('streaming: a press that went out and closed its window keeps its action_id and says the readback is pending', async () => {
  const h = await setup();
  try {
    const id = await h.observe({ ...TARGET, fresh: true, streaming: true });
    h.helper['control.act'] = () => {
      h.helper['control.observe'] = err('window_gone');
      return ok({ effect: 'confirmed' });
    };
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.ok(r.result?.action_id);
    assert.deepEqual([r.result?.readback_pending, r.result?.effect, r.result?.verified], [true, 'confirmed', true]);
  } finally { h.cleanup(); }
});

test('streaming: a slight move while the first act checks the held keys is pointer_moved, and the retry on a fresh look goes', async () => {
  const h = await setup();
  try {
    const request = { ...TARGET, streaming: true, fresh: true };
    const id = await h.observe(request);
    const keys = h.helper['input.modifiers'] as () => HelperAnswer;
    h.helper['input.modifiers'] = () => {
      h.helper['input.modifiers'] = keys;
      h.host.event('input.activity', { kind: 'move', motion: 'nudge' });
      return keys();
    };
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'pointer_moved');
    const r = await h.ask('desktop_act', { snapshot_id: await h.observe(request), ...PRESS });
    assert.ok(r.result?.action_id, JSON.stringify(r));
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('agentd gone: its writer and sessions end, the input watch stops, and the next agentd\'s session acts', async () => {
  const h = await setup(), other = { session_id: 'second' };
  try {
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe({ ...TARGET, streaming: true }), ...PRESS })).result?.action_id);
    h.host.agentd(false);
    await settle(40);
    assert.deepEqual(h.sent('input.watch').at(-1)![1], { enabled: false });
    h.host.agentd(true);
    const r = await h.ask('desktop_act', { snapshot_id: await h.observe({ ...TARGET, streaming: true }, other), ...PRESS }, other);
    assert.ok(r.result?.action_id, JSON.stringify(r));
    assert.equal(h.sent('control.act').length, 2);
  } finally { h.cleanup(); }
});

test('a refusal before the act is sent says dispatched: false; one after it was sent does not', async () => {
  const refused = async (h: Awaited<ReturnType<typeof setup>>, params: Record<string, unknown>) =>
    (await h.ask('desktop_act', params)).error;
  const { h } = await timed(ok({ focus: null, app_pid: OWN }));
  try {
    assert.deepEqual(await refused(h, { snapshot_id: 'o-t-99', ...PRESS }).then(e => [e?.code, e?.dispatched]), ['stale_snapshot', false]);
    let id = await h.observe({ ...TARGET, streaming: true });
    h.host.event('input.activity', { kind: 'move', motion: 'nudge' });
    assert.deepEqual(await refused(h, { snapshot_id: id, ...PRESS }).then(e => [e?.code, e?.dispatched]), ['pointer_moved', false]);
    await h.advance(1000);
    h.host.event('input.activity', { kind: 'key', own: true });
    assert.deepEqual(await refused(h, { snapshot_id: await h.observe(), action: 'key', key: 'return' }).then(e => [e?.code, e?.dispatched]),
      ['foreground_required', false]);
    await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS });
    h.host.event('input.activity', { kind: 'click' });
    await h.advance(1000);
    id = await h.observe();
    assert.deepEqual(await refused(h, { snapshot_id: id, ...PRESS }).then(e => [e?.code, e?.dispatched]), ['user_paused', false]);
    h.helper['control.act'] = err('occluded_target');
    assert.deepEqual(await refused(h, { snapshot_id: await h.observe(), action: 'click', x: 20, y: 20 }).then(e => [e?.code, e?.dispatched]),
      ['occluded_target', undefined]);
    h.helper['control.act'] = () => {
      h.host.event('input.activity', { kind: 'click' });
      return ok({ effect: 'unverifiable' });
    };
    await h.advance(1000);
    assert.deepEqual(await refused(h, { snapshot_id: await h.observe(), ...PRESS }).then(e => [e?.code, e?.dispatched]),
      ['user_paused', undefined]);
    assert.equal(h.sent('control.act').length, 3);
  } finally { h.cleanup(); }
});

test('act: bad points and elements are refused before the helper', async () => {
  const h = await setup();
  try {
    let id = await h.observe();
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 801, y: 1 })).error?.code, 'invalid_point');
    id = await h.observe();
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e7' })).error?.code, 'element_required');
    assert.deepEqual(h.sent('control.act'), []);
    assert.equal(h.host.state.phase, 'failed');
  } finally { h.cleanup(); }
});

for (const [lng, shown] of [['en', 'The point must be inside the target window'], ['ja', '座標は対象ウィンドウ内でなければなりません']]) {
  test(`a refused act: the card says why in ${lng}, agentd still reads Chinese`, async () => {
    await i18n.changeLanguage(lng);
    const h = await setup();
    try {
      const id = await h.observe();
      const r = await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 801, y: 1 });
      assert.equal(r.error?.message, '坐标必须位于目标窗口范围内');
      assert.deepEqual([h.host.state.phase, h.host.state.action], ['failed', shown]);
    } finally {
      h.cleanup();
      await i18n.changeLanguage('zh-Hans');
    }
  });
}

test('a snapshot older than 60 s is stale', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    await h.advance(60_000);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.deepEqual(h.sent('control.act'), []);
  } finally { h.cleanup(); }
});

test('a snapshot belongs to the session that took it', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    assert.equal(await h.observe(TARGET, { session_id: 's2' }), 'o-t-2');
    assert.equal((await h.ask('desktop_act', { snapshot_id: 'o-t-2', ...PRESS })).error?.code, 'stale_snapshot');
    assert.ok(id);
    assert.deepEqual(h.sent('control.act'), []);
  } finally { h.cleanup(); }
});

test('blacklisted apps and window titles, browsers and this shell are never observed', async () => {
  const h = await setup({ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.Notes'], title_patterns: ['^notes\\.txt$'] }) });
  try {
    assert.equal((await h.ask('desktop_observe', { pid: 800, window_id: 77 })).error?.code, 'blacklisted');
    assert.equal((await h.ask('desktop_observe', { pid: 900, window_id: 55 })).error?.code, 'browser_driver_required');
    assert.equal((await h.ask('desktop_observe', { pid: OWN, window_id: 10 })).error?.code, 'target_ambiguous');
    assert.equal((await h.ask('desktop_observe', { bundle_id: 'local.agenticcomplex.companion' })).error?.code, 'target_ambiguous');
    h.state.blacklist = NO_RULES;
    await h.observe();
    h.state.blacklist = parseBlacklist({ mode: 'deny', title_patterns: ['^notes\\.txt$'] });
    const r = await h.ask('desktop_observe', TARGET);
    assert.equal(r.error?.code, 'blacklisted');
    assert.equal(r.error?.message, '此窗口标题被排除');
    assert.equal(h.sent('control.observe').length, 1);
  } finally { h.cleanup(); }
});

test('her own windows are neither read nor acted on, even by a snapshot id', async () => {
  const h = await setup();
  try {
    assert.equal((await h.ask('desktop_observe', { pid: OWN })).error?.code, 'target_ambiguous');
    assert.equal((await h.ask('desktop_status', { target: { bundle_id: 'local.agenticcomplex.companion' } })).error?.code, 'target_ambiguous');
    assert.equal((await h.ask('desktop_act', { snapshot_id: 'o-own', ...PRESS })).error?.code, 'stale_snapshot');
    assert.deepEqual([h.sent('control.observe'), h.sent('control.act')], [[], []]);
  } finally { h.cleanup(); }
});

test('a system dialog is not a target: only layer-0 windows are asked for, and a window outside them is refused', async () => {
  const h = await setup();
  try {
    // A permission or login dialog is not a layer-0 window: the helper's layer-0 list leaves it out.
    assert.equal((await h.ask('desktop_observe', { pid: 702, window_id: 9001 })).error?.code, 'target_ambiguous');
    assert.ok(h.sent('windows.list').every(([, p]) => p.layer0_only === true));
    assert.deepEqual(h.sent('control.observe'), []);
  } finally { h.cleanup(); }
});

test('a password field is neither filled nor read, and secure input stops reading and acting', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['control.act'] = err('secure_element');
    const fill = await h.ask('desktop_act', { snapshot_id: id, action: 'set_value', element_id: 'e1', text: 'hunter2' });
    assert.deepEqual(fill.error, { code: 'secure_element', message: '出于安全策略，不操作密码输入框', retryable: false });
    h.helper['control.read'] = err('secure_element');
    const read = await h.ask('desktop_verify', { snapshot_id: await h.observe(), element_id: 'e1', expected_value: 'x' });
    assert.equal(read.error?.code, 'secure_element');
    h.helper['control.act'] = err('secure_input');
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).error?.code, 'secure_input');
    h.helper['control.observe'] = err('secure_input');
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'secure_input');
  } finally { h.cleanup(); }
});

test('the shell refuses to read or act while secure input is on or the screen is locked, whatever the helper would do', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['attention.sample'] = ok({ ts: 0, front: null, locked: false, secure_input: true });
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'secure_input');
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'secure_input');
    h.helper['attention.sample'] = err('timeout');
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'secure_input', 'an unanswered sample counts as secure input');
    h.helper['attention.sample'] = ok({ ts: 0, front: null, locked: true, secure_input: false });
    const locked = await h.ask('desktop_observe', TARGET);
    assert.deepEqual(locked.error, { code: 'screen_locked', message: '屏幕已锁定，暂不读取或操作窗口', retryable: false });
    assert.deepEqual([h.sent('control.observe').length, h.sent('control.act').length], [1, 0]);
  } finally { h.cleanup(); }
});

test('a window whose title is not readable is not observed while the blacklist has title rules', async () => {
  // windows.list's CG titles are null without Screen Recording; the AX observation would still read the window.
  const untitled = (p: Record<string, unknown>) => ok({ windows: WINDOWS.filter((w) => w.pid === p.pid).map((w) => ({ ...w, title: null })) });
  const h = await setup({ helper: { 'windows.list': untitled } });
  try {
    await h.observe();
    h.state.blacklist = parseBlacklist({ mode: 'deny', title_patterns: ['^notes\\.txt$'] });
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true });
    assert.equal(r.error?.code, 'blacklisted');
    assert.equal(h.sent('control.observe').length, 1);
    h.state.blacklist = parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.Notes'] });
    assert.ok((await h.ask('desktop_observe', TARGET)).result);
  } finally { h.cleanup(); }
});

test('a window title blacklisted after the observation is neither acted on nor read', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.state.blacklist = parseBlacklist({ mode: 'deny', title_patterns: ['^notes\\.txt$'] });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'blacklisted');
    assert.equal((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_value: 'hello' })).error?.code, 'blacklisted');
    assert.deepEqual([h.sent('control.act'), h.sent('control.read')], [[], []]);
  } finally { h.cleanup(); }
});

test('an app blacklisted after the observation is not acted on', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.state.blacklist = parseBlacklist({ mode: 'deny', app_names: ['TextEdit'] });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'blacklisted');
    assert.deepEqual(h.sent('control.act'), []);
  } finally { h.cleanup(); }
});

test('a moved window is target_changed only for coordinate actions, not element actions', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['windows.list'] = ok({ windows: [{ ...WINDOWS[0], bounds: { ...WINDOWS[0].bounds, x: 5 } }] });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 10, y: 10 })).error?.code, 'target_changed');
    assert.deepEqual(h.sent('control.act'), []);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result?.effect, 'unverifiable');
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('the new actions reach the helper as control.act asks for them; only the coordinate ones need the window unmoved', async () => {
  const h = await setup();
  try {
    const asks: Record<string, unknown>[] = [
      { action: 'key', key: 's', modifiers: ['cmd'], element_id: 'e1' }, { action: 'insert_text', text: 'bread' },
      { action: 'select', element_id: 'e1', start: 0, length: 4 }, { action: 'right_click', x: 10, y: 10 },
      { action: 'double_click', x: 10, y: 10 }, { action: 'drag', x: 10, y: 10, to_x: 200, to_y: 30 },
    ];
    for (const ask of asks) {
      const id = await h.observe();
      assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...ask })).result?.effect, 'unverifiable', JSON.stringify(ask));
      assert.deepEqual(h.sent('control.act').at(-1)![1], { snapshot_id: id, ...ask });
    }
    const listed = h.helper['windows.list'];
    const moved = async (ask: Record<string, unknown>) => {
      const id = await h.observe();
      h.helper['windows.list'] = ok({ windows: [{ ...WINDOWS[0], bounds: { ...WINDOWS[0].bounds, x: 5 } }] });
      const r = await h.ask('desktop_act', { snapshot_id: id, ...ask });
      h.helper['windows.list'] = listed;
      return r;
    };
    for (const ask of asks.slice(3)) assert.equal((await moved(ask)).error?.code, 'target_changed', ask.action as string);
    assert.equal(h.sent('control.act').length, asks.length);
    for (const ask of asks.slice(0, 3)) assert.ok((await moved(ask)).result, ask.action as string);
  } finally { h.cleanup(); }
});

test('a refused key combination and a select the control cannot take say so; a password field takes no key and no text', async () => {
  const h = await setup();
  try {
    h.helper['control.act'] = err('action_refused');
    const key = await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'key', key: 'q', modifiers: ['cmd'] });
    assert.deepEqual(key.error, { code: 'action_refused', message: i18n.t('appMain:controlError.keyRefused', { lng: 'zh-Hans' }),
      retryable: false });
    const press = await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS });
    assert.equal(press.error?.message, '控件未响应此操作，请重新观察结果后再决定下一步');
    h.helper['control.act'] = err('unsupported_action');
    const select = await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'select', element_id: 'e1', text: 'To' });
    assert.deepEqual(select.error, { code: 'unsupported', message: i18n.t('appMain:controlError.selectUnsupported', { lng: 'zh-Hans' }),
      retryable: false });
    h.helper['control.act'] = err('secure_element');
    for (const ask of [{ action: 'key', key: 'return' }, { action: 'insert_text', text: 'hunter2' }]) {
      assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...ask })).error?.code, 'secure_element', ask.action);
    }
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'key', key: 'enter' })).error?.code, 'invalid_key');
    assert.equal(h.sent('control.act').length, 5);
  } finally { h.cleanup(); }
});

test('a helper refusal that says why: agentd reads the reason after the fixed words, the card shows the fixed words alone', async () => {
  const h = await setup();
  const refused = (message: string) => ({ ok: false, error: { code: 'action_refused', message } }) as HelperAnswer;
  try {
    const why = 'the combo box takes a value only with the keyboard focus, which AX cannot give it; click it first';
    h.helper['control.act'] = refused(why);
    const r = await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'set_value', element_id: 'e1', text: 'x' });
    assert.deepEqual(r.error, { code: 'action_refused', message: `控件未响应此操作，请重新观察结果后再决定下一步（helper: ${why}）`,
      retryable: false });
    assert.deepEqual([h.host.state.phase, h.host.state.action], ['failed', i18n.t('appMain:controlError.actionRefused')]);
    h.helper['control.act'] = refused('cmd+q is refused as quit: it acts outside the target window');
    const key = await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'key', key: 'q', modifiers: ['cmd'] });
    assert.equal(key.error?.message, `${i18n.t('appMain:controlError.keyRefused', { lng: 'zh-Hans' })}`
      + '（helper: cmd+q is refused as quit: it acts outside the target window）');
    h.helper['control.act'] = refused('x'.repeat(300));
    const long = await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS });
    assert.equal(long.error?.message, `控件未响应此操作，请重新观察结果后再决定下一步（helper: ${'x'.repeat(200)}）`);
  } finally { h.cleanup(); }
});

test('Stop: an act waiting on the helper sends nothing after it, and the session stays stopped until agentd releases it', async () => {
  let release: () => void = () => {};
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['windows.list'] = (p) => new Promise((resolve) => {
      release = () => resolve(ok({ windows: WINDOWS.filter((w) => w.pid === p.pid) }));
    });
    const before = h.sent('windows.list').length;
    const acting = h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    for (let i = 0; i < 50 && h.sent('windows.list').length === before; i += 1) await new Promise((r) => setTimeout(r, 5));
    void h.host.stopControl();
    release();
    assert.equal((await acting).error?.code, 'stopped');
    assert.deepEqual(h.sent('control.act'), []);
    await h.advance(0);
    assert.deepEqual([h.host.state.phase, h.host.state.action], ['paused', '已停止']);
    h.helper['windows.list'] = (p) => ok({ windows: WINDOWS.filter((w) => w.pid === p.pid) });
    const again = await h.ask('desktop_observe', TARGET);
    assert.deepEqual(again.error, { code: 'stopped', message: '用户已停止这次电脑操作；用户再次要求前不要继续', retryable: false });
    assert.equal((await h.ask('desktop_status')).result?.stopped, true);
    assert.deepEqual((await h.ask('desktop_release')).result, { released: true });
    assert.ok(await h.observe());
  } finally { h.cleanup(); }
});

for (const [name, interrupt, code] of [
  ['Stop', (h: Awaited<ReturnType<typeof setup>>) => void h.host.stopControl(), 'stopped'],
  ['the user\'s input', (h: Awaited<ReturnType<typeof setup>>) => h.host.event('input.activity', { kind: 'key' }), 'user_paused'],
  ['desktop_cancel', (h: Awaited<ReturnType<typeof setup>>) => void h.ask('desktop_cancel'), 'stopped'],
] as const) {
  test(`${name} while control.act is at the helper cancels it there, and its late success is not one`, async () => {
    const h = await setup();
    let signal: AbortSignal | undefined, release: () => void = () => {};
    try {
      const id = await h.observe();
      h.helper['control.act'] = (_p, s) => {
        signal = s;
        return new Promise((resolve) => { release = () => resolve(ok({ effect: 'unverifiable' })); });
      };
      const acting = h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      for (let i = 0; i < 50 && h.sent('control.act').length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
      interrupt(h);
      await settle(40);
      release();
      assert.equal((await acting).error?.code, code);
      assert.equal(signal?.aborted, true);
    } finally {
      release();
      h.cleanup();
    }
  });
}

test('the user\'s own input between two acts: the next act is user_paused once, even on the snapshot an act returned, then they go on', async () => {
  const h = await setup();
  try {
    const first = await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS });
    h.host.event('input.activity', { kind: 'mouse_down' });
    await h.advance(0);
    assert.deepEqual([h.host.state.phase, h.host.state.action], ['paused', '检测到键盘或鼠标输入，当前操作已停止']);
    await h.advance(2000);
    assert.equal((await h.ask('desktop_act', { snapshot_id: first.result?.snapshot_id, ...PRESS })).error?.code, 'user_paused');
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
    await h.advance(300);
    // A fresh observation after the input does not take its place.
    h.host.event('input.activity', { kind: 'scroll' });
    await h.advance(2000);
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).error?.code, 'user_paused');
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
    assert.equal(h.sent('control.act').length, 3);
  } finally { h.cleanup(); }
});

test('the user\'s input after a session\'s look and before its first act, while none has acted: that act is user_paused', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.host.event('input.activity', { kind: 'mouse_down' });
    await h.advance(2000);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'user_paused');
    assert.deepEqual(h.sent('control.act'), []);
    assert.ok(h.logs.includes('computer control: user input pauses this act session=s1'), h.logs.join('\n'));
    // A look after the input goes on.
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
  } finally { h.cleanup(); }
});

test('a session\'s first act within USER_QUIET_MS of the user\'s input is user_paused, though no session had acted', async () => {
  const h = await setup();
  try {
    h.host.event('input.activity', { kind: 'key' });
    await h.advance(500);
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).error?.code, 'user_paused');
    await h.advance(300);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
  } finally { h.cleanup(); }
});

test('each stop by the user\'s input is logged once with its session: the act at hand, or the next act marked', async () => {
  const h = await setup();
  try {
    const id = await h.observe(), plain = h.helper['control.observe'];
    h.helper['control.observe'] = scripted(['~1 text 1', '~1 text 2', '~1 text 3']);
    h.hooks.onSleep = () => h.host.event('input.activity', { kind: 'key' });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result?.user_acted, true);
    h.hooks.onSleep = () => {};
    h.helper['control.observe'] = plain;
    await h.advance(1000);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
    h.host.event('input.activity', { kind: 'scroll' });
    h.host.event('input.activity', { kind: 'key' });
    await h.advance(0);
    assert.deepEqual(h.logs.filter((l) => l.startsWith('computer control: user input')),
      ['computer control: user input stops the act at hand session=s1', 'computer control: user input marks the next act session=s1']);
  } finally { h.cleanup(); }
});

test('an input that cut the act at hand short is told by that act alone, and one before a release by none', async () => {
  const h = await setup();
  try {
    const id = await h.observe(), plain = h.helper['control.observe'];
    h.helper['control.observe'] = scripted(['~1 text 1', '~1 text 2', '~1 text 3']);
    h.hooks.onSleep = () => h.host.event('input.activity', { kind: 'key' });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result?.user_acted, true);
    h.hooks.onSleep = () => {};
    h.helper['control.observe'] = plain;
    await h.advance(1000);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
    await h.advance(300);
    h.host.event('input.activity', { kind: 'key' });
    await h.advance(1000);
    assert.deepEqual((await h.ask('desktop_release')).result, { released: true });
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
  } finally { h.cleanup(); }
});

test('without the input monitor nothing is acted on; once input.watch works, an act needs a look read while it watched', async () => {
  let watchOk = false;
  const h = await setup({ helper: { 'input.watch': () => (watchOk ? ok({ watching: true }) : err('permission_denied')) } });
  try {
    const id = await h.observe();
    const fail = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.equal(fail.error?.code, 'input_monitor_unavailable');
    assert.ok(!(fail.error?.message ?? '').includes('重启'));
    assert.ok(h.logs.includes('computer control: user input detection unavailable: input.watch failed code=permission_denied'), h.logs.join('\n'));
    assert.deepEqual(h.sent('control.act'), []);
    watchOk = true;
    // Input before the watch started was never counted: that look cannot show the user did nothing since.
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.deepEqual(h.sent('control.act'), []);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
  } finally { h.cleanup(); }
});

test('a look whose input watch stopped before the act is not acted on, though the watch is on again', async () => {
  const h = await setup({ plugins: { read: true, act: false } });
  try {
    await h.observe({ ...TARGET, watch_input: true }, { session_id: 'guide' });
    const id = await h.observe();
    assert.deepEqual((await h.ask('desktop_release', {}, { session_id: 'guide' })).result, { released: true });
    assert.deepEqual(h.sent('input.watch').map(([, p]) => p), [{ enabled: true }, { enabled: false }]);
    h.state.plugins = { read: true, act: true };
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.deepEqual(h.sent('control.act'), []);
  } finally { h.cleanup(); }
});

test('an acting session holds the input monitor: another watcher stopping (the character hidden) leaves it on, as desktop_status says', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-helper-'));
  writeFileSync(join(dir, 'helper.cjs'), WATCHING_HELPER);
  const supervisor = new HelperSupervisor({ executable: process.execPath, prefix: [join(dir, 'helper.cjs')], supportDir: dir, clientVersion: 'test' });
  const watching = async () => {
    const r = await supervisor.request('watching');
    return r.ok && r.result.watching === true;
  };
  supervisor.start();
  try {
    assert.ok(await until(10, () => supervisor.state.kind === 'running'));
    const h = await setup({ helper: { 'input.watch': (p, signal, watcher) => supervisor.request('input.watch', p, signal, watcher) } });
    try {
      // MouseDowns watches while the character is shown.
      await supervisor.request('input.watch', { enabled: true }, undefined, 'mouse');
      let id = await h.observe();
      assert.ok((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result);
      await supervisor.request('input.watch', { enabled: false }, undefined, 'mouse');
      assert.equal(await watching(), true);
      assert.equal((await h.ask('desktop_status')).result?.input_monitor_ready, true);
      await h.advance(300);
      id = await h.observe();
      assert.ok((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result);
      // The session given back, nobody watches.
      assert.deepEqual((await h.ask('desktop_release')).result, { released: true });
      await settle(40);
      assert.equal(await watching(), false);
      assert.equal((await h.ask('desktop_status')).result?.input_monitor_ready, false);
    } finally { h.cleanup(); }
  } finally {
    await supervisor.stop();
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mouse_up does not stop an act', async () => {
  const h = await setup();
  try {
    let id = await h.observe();
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result);
    await h.advance(300);
    id = await h.observe();
    h.host.event('input.activity', { kind: 'mouse_up' });
    await h.advance(0);
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result);
  } finally { h.cleanup(); }
});

test('verify: reads the element and compares; what it read comes back only on an observation with text', async () => {
  const h = await setup();
  try {
    const bare = await h.observe();
    assert.deepEqual((await h.ask('desktop_verify', { snapshot_id: bare, element_id: 'e1', expected_value: 'hello' })).result,
      { effect: 'confirmed', verified: true });
    const id = await h.observe({ ...TARGET, include_text: true });
    assert.deepEqual((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1' })).result,
      { effect: 'unknown', verified: false, reason: '需要明确预期值或标题' });
    assert.deepEqual((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_value: 'hello' })).result,
      { effect: 'confirmed', verified: true, value: 'hello', title: 'To' });
    assert.equal(h.host.state.phase, 'completed');
    assert.deepEqual((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_title: 'From' })).result,
      { effect: 'unsatisfied', verified: false, value: 'hello', title: 'To' });
    assert.equal((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e9', expected_value: 'x' })).error?.code, 'element_required');
    assert.deepEqual(h.sent('control.read')[1][1], { snapshot_id: id, element_id: 'e1' });
  } finally { h.cleanup(); }
});

test('verify: a switch\'s value is compared as its text, and what was read comes back redacted', async () => {
  const h = await setup();
  try {
    const id = await h.observe({ ...TARGET, include_text: true });
    for (const [value, expected, effect] of [[1, '1', 'confirmed'], ['1', '1', 'confirmed'], [0, '1', 'unsatisfied'], [true, 'true', 'confirmed'],
      [null, '', 'unsatisfied']] as const) {
      h.helper['control.read'] = ok({ value, title: null });
      const r = await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_value: expected });
      assert.deepEqual(r.result, { effect, verified: effect === 'confirmed', value: value === null ? null : String(value), title: null });
    }
    h.helper['control.read'] = ok({ value: 'write to a@b.com', title: 'To' });
    const r = await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_value: 'write to a@b.com' });
    assert.deepEqual([r.result?.effect, (r.result?.value as string).includes('a@b.com')], ['confirmed', false]);
  } finally { h.cleanup(); }
});

test('the helper not running: native_error, and the card says the tool did not finish', async () => {
  const h = await setup();
  try {
    h.helper['apps.running'] = err('helper_exited');
    const r = await h.ask('desktop_observe', TARGET);
    assert.deepEqual(r.error, { code: 'native_error', message: '桌面控制组件执行失败', retryable: false });
    assert.equal(h.host.state.phase, 'failed');
    assert.ok(h.logs.some((l) => l.includes('apps.running failed code=helper_exited')));
  } finally { h.cleanup(); }
});

test('an act that timed out at the helper may have acted: it is not retried and its snapshot is stale', async () => {
  const h = await setup({ helper: { 'control.act': err('helper_timeout') } });
  try {
    const id = await h.observe();
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'native_error');
    assert.equal(h.sent('control.act').length, 1);
    await h.advance(300);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('helper failures come back as the control error codes; a missing system permission says where to allow it', async () => {
  const h = await setup({ helper: { 'control.observe': err('permission_denied') } });
  try {
    assert.deepEqual((await h.ask('desktop_observe', TARGET)).error, { code: 'ax_permission_required',
      message: '辅助功能权限未授予：请在系统设置的「隐私与安全性 › 辅助功能」中允许本应用', retryable: false });
    assert.deepEqual(h.sent('permissions.request'), []);
  } finally { h.cleanup(); }
});

test('desktop_cancel stops only its own session at once; the next request of that session goes on', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    assert.deepEqual((await h.ask('desktop_cancel', {}, { session_id: 's2' })).result, { cancelled: false, cleanup_pending: false });
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result);
    await h.advance(300);
    await h.observe();
    assert.deepEqual((await h.ask('desktop_cancel')).result, { cancelled: true, cleanup_pending: true });
    await h.advance(0);
    assert.equal(h.host.state.action, '任务已取消');
    assert.ok(await h.observe());
  } finally { h.cleanup(); }
});

test('desktop_release gives the session back', async () => {
  const h = await setup();
  try {
    await h.observe();
    assert.deepEqual((await h.ask('desktop_release', {}, { session_id: 's2' })).result, { released: false });
    assert.deepEqual((await h.ask('desktop_release')).result, { released: true });
    assert.equal(h.host.state.phase, 'ready');
  } finally { h.cleanup(); }
});

test('bad requests: unknown methods, missing sessions', async () => {
  const h = await setup();
  try {
    assert.equal((await h.ask('desktop_drag')).error?.code, 'unknown_method');
    assert.equal((await h.ask('desktop_status', {}, { session_id: '' })).error?.code, 'invalid_request');
  } finally { h.cleanup(); }
});

test('a new helper is asked for the endpoint again, and old snapshots are dropped', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.host.helper(false);
    h.host.helper(true);
    await h.advance(0);
    assert.equal(h.sent('control.listen').length, 2);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
  } finally { h.cleanup(); }
});

test('a request of a helper that went ends without an answer, and never answers the new helper\'s same conn', async () => {
  // The observe's first apps.running waits until the helper went; the later ones answer at once.
  const gate: { release: (() => void) | null } = { release: null };
  const h = await setup({ helper: { 'apps.running': () => (gate.release ? ok({ apps: APPS })
    : new Promise((resolve) => { gate.release = () => resolve(ok({ apps: APPS })); })) } });
  try {
    const request = { id: 'old', method: 'desktop_observe', session_id: 's1', params: TARGET };
    let ended = false;
    void h.host.serve(1, request).then(() => { ended = true; });
    for (let i = 0; i < 50 && h.sent('apps.running').length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    h.host.helper(false);
    h.host.helper(true);
    gate.release?.();
    await h.advance(0);
    assert.equal(ended, true);
    assert.deepEqual(h.sent('control.respond'), []);
  } finally {
    gate.release?.();
    h.cleanup();
  }
});

test('computerUse.state, computerUse.stop and computerUse.onState over the host', async () => {
  assert.throws(() => computerUseOps({} as OpsContext)['computerUse.state']([], {} as never), /not_implemented/);
  const h = await setup({ plugins: { read: true, act: false } });
  try {
    const ops = computerUseOps({ computerUse: h.host } as unknown as OpsContext);
    assert.equal(ops['computerUse.grant'], undefined);
    await h.observe();
    assert.deepEqual(ops['computerUse.state']([], {} as never), { granted: ['observation', 'text', 'image'], active: false });
    const pushed: StreamEvent[] = [];
    const page = { generation: 1, subscribe: (_g: number, _op: string, _id: number, source: { subscribe: (f: (e: StreamEvent) => void, r: () => void) => unknown }) => {
      source.subscribe((e) => pushed.push(e), () => {});
    } };
    ops['computerUse.onState']([7], page as never);
    assert.equal(ops['computerUse.stop']([], {} as never), null);
    await h.advance(0);
    assert.deepEqual(pushed.map((e) => [e.event, JSON.parse(e.data)]), [['state', { active: false, granted: ['observation', 'text', 'image'] }]]);
  } finally {
    h.cleanup();
  }
});

test('the host publishes display text and the window and session it works on', async () => {
  const name = `Text   ${'A'.repeat(60)}`;
  const h = await setup({ helper: { 'apps.running': ok({ apps: [{ ...APPS[0], name }] }) } });
  try {
    await h.observe();
    // displayState: whitespace runs as one space, 48 code points and an ellipsis.
    assert.equal(h.host.state.targetApp, `Text ${'A'.repeat(43)}…`);
    assert.deepEqual(h.host.state.scopeChips, ['窗口 640', '会话 s1']);
    assert.deepEqual((await h.ask('desktop_release')).result, { released: true });
    assert.equal(h.host.state.phase, 'ready');
  } finally {
    h.cleanup();
  }
});

const GUIDE = { session_id: 'guide' };
const NOTES = { pid: 800, window_id: 77 };
/** desktop_verify of `id`: an error code, or 'ok'. */
const verified = async (h: Awaited<ReturnType<typeof setup>>, id: string, extra: Record<string, unknown> = {}) => {
  const r = await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_value: 'hello' }, extra);
  return r.error?.code ?? 'ok';
};

test('each session keeps its own observations: another session\'s read, cancel or release leaves them', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    await h.observe(TARGET, GUIDE);
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result, 'after another session read the window');
    const next = await h.observe();
    await h.observe(TARGET, GUIDE);
    assert.deepEqual((await h.ask('desktop_cancel', {}, GUIDE)).result, { cancelled: true, cleanup_pending: true });
    assert.deepEqual((await h.ask('desktop_release', {}, GUIDE)).result, { released: true });
    await h.advance(0);
    assert.ok((await h.ask('desktop_act', { snapshot_id: next, ...PRESS })).result, 'after another session cancelled and released');
  } finally { h.cleanup(); }
});

test('a read ends only its session\'s last read of that window', async () => {
  const h = await setup();
  try {
    const first = await h.observe(), notes = await h.observe(NOTES);
    assert.equal(await verified(h, first), 'ok');
    await h.observe();
    assert.deepEqual([await verified(h, first), await verified(h, notes)], ['stale_snapshot', 'ok']);
  } finally { h.cleanup(); }
});

test('an act ends every look of its session and every session\'s look at that window, not another session\'s at another window', async () => {
  const h = await setup();
  try {
    const mine = await h.observe(NOTES), id = await h.observe();
    const theirs = await h.observe(TARGET, GUIDE), theirsElsewhere = await h.observe(NOTES, GUIDE);
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).result);
    assert.deepEqual([await verified(h, mine), await verified(h, theirs, GUIDE), await verified(h, theirsElsewhere, GUIDE)],
      ['stale_snapshot', 'stale_snapshot', 'ok']);
  } finally { h.cleanup(); }
});

for (const method of ['desktop_cancel', 'desktop_release']) {
  test(`${method} while an act still checks its window: the act sends nothing, and the session's next request goes on`, async () => {
    let release: () => void = () => {};
    const h = await setup();
    try {
      const id = await h.observe(), listed = h.helper['windows.list'] as (p: Record<string, unknown>) => HelperAnswer;
      h.helper['windows.list'] = (p) => new Promise((resolve) => { release = () => resolve(listed(p)); });
      const before = h.sent('windows.list').length;
      const acting = h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      for (let i = 0; i < 50 && h.sent('windows.list').length === before; i += 1) await new Promise((r) => setTimeout(r, 5));
      void h.ask(method);
      h.helper['windows.list'] = listed;
      release();
      assert.equal((await acting).error?.code, 'stopped');
      assert.deepEqual(h.sent('control.act'), []);
      assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
    } finally {
      release();
      h.cleanup();
    }
  });

  test(`${method} while a look starts the input watch: nothing is read after it`, async () => {
    let release: () => void = () => {};
    const h = await setup({ helper: { 'input.watch': () => new Promise((resolve) => { release = () => resolve(ok({ watching: true })); }) } });
    try {
      const looking = h.ask('desktop_observe', TARGET);
      for (let i = 0; i < 50 && h.sent('input.watch').length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
      void h.ask(method);
      release();
      assert.equal((await looking).error?.code, 'stopped');
      assert.deepEqual(h.sent('control.observe'), []);
    } finally {
      release();
      h.cleanup();
    }
  });
}

test('desktop_cancel while a look waits to read an app again that did not answer: it is not read again', async () => {
  const h = await setup();
  try {
    h.helper['control.observe'] = err('ax_timeout');
    h.hooks.onSleep = () => void h.ask('desktop_cancel');
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'stopped');
    assert.equal(h.sent('control.observe').length, 1);
  } finally { h.cleanup(); }
});

/** windows.list that runs `then` at its `n`th call from now, before it answers. */
const atListing = (h: Awaited<ReturnType<typeof setup>>, n: number, then: () => void) => {
  const listed = h.helper['windows.list'] as (p: Record<string, unknown>) => HelperAnswer;
  let calls = 0;
  h.helper['windows.list'] = (p) => {
    calls += 1;
    if (calls === n) then();
    return listed(p);
  };
};

test('the user\'s input while the settling window is checked: no read is sent after it', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['control.observe'] = scripted(['~1 text 1', '~1 text 2', '~1 text 3']);
    // The act's own check of its window, then the first settle read's.
    atListing(h, 2, () => h.host.event('input.activity', { kind: 'key' }));
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.equal(r.result?.user_acted, true);
    assert.equal(h.sent('control.observe').length, 1);
  } finally { h.cleanup(); }
});

test('the user\'s input while a settled read is matched to its window: the act says the user acted', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.helper['control.observe'] = scripted(['~1 text 1', '~1 text 1']);
    // The act's check; each settle read checks the window before and after it: the second read's check after.
    atListing(h, 5, () => h.host.event('input.activity', { kind: 'key' }));
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.equal(r.result?.user_acted, true, JSON.stringify(r));
  } finally { h.cleanup(); }
});

test('an act that settled leaves the card at what it did, and computer use is not active', async () => {
  const h = await setup();
  try {
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
    assert.deepEqual([h.host.state.phase, h.host.state.action, h.host.computerUse.active], ['ready', '操作已发送，结果待验证，请重新观察确认', false]);
    await h.advance(300);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'set_value', element_id: 'e1', text: 'x' })).result);
    assert.deepEqual([h.host.state.phase, h.host.state.action, h.host.computerUse.active], ['completed', '已读回确认结果，后续操作需重新观察', false]);
  } finally { h.cleanup(); }
});

test('a look without text is never a diff against one with text, nor the other way', async () => {
  const h = await setup();
  try {
    await h.observe({ ...TARGET, include_text: true });
    const plain = await h.observe();
    await h.observe();
    await h.observe({ ...TARGET, include_text: true });
    assert.deepEqual(h.sent('control.observe').map(([, p]) => p.previous), [undefined, undefined, plain, undefined]);
  } finally { h.cleanup(); }
});

test('a helper that went gives the input watch up, so that no new helper is asked for it; a read there asks again', async () => {
  const h = await setup();
  try {
    await h.observe();
    h.host.helper(false);
    assert.deepEqual(h.sent('input.watch').map(([, p]) => p), [{ enabled: true }, { enabled: false }]);
    h.host.helper(true);
    await h.advance(0);
    await h.observe();
    assert.deepEqual(h.sent('input.watch').map(([, p]) => p), [{ enabled: true }, { enabled: false }, { enabled: true }]);
  } finally { h.cleanup(); }
});

test('per-session cancel controllers are cleaned up once session calls finish normally', async () => {
  const h = await setup();
  try {
    const cancels = (h.host as unknown as { cancels: Map<string, unknown> }).cancels;
    for (let i = 0; i < 10; i += 1) {
      const r = await h.ask('desktop_status', {}, { session_id: `ephemeral-${i}` });
      assert.ok(r.result);
    }
    assert.equal(cancels.size, 0, 'completed sessions do not leak AbortControllers');

    // Concurrent calls for the same session keep their controller until all finish.
    const a = h.ask('desktop_status', {}, { session_id: 'concurrent-1' });
    const b = h.ask('desktop_status', {}, { session_id: 'concurrent-1' });
    assert.equal(cancels.size, 1);
    await Promise.all([a, b]);
    assert.equal(cancels.size, 0);
  } finally { h.cleanup(); }
});

test('control.listen sends a 64-hex token, writes a 0600 token file, rotates on helper restart and unlinks on stop', async () => {
  const h = await setup();
  try {
    const tokenFile = controlTokenPath(h.endpoint);
    const first = h.sent('control.listen')[0][1].token as string;
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(readFileSync(tokenFile, 'utf8'), first);
    if (shellPlatform() === 'mac') {
      assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(tokenFile)).mode & 0o777, 0o700);
    }

    // Helper exits: stale token file is unlinked immediately.
    h.host.helper(false);
    assert.equal(existsSync(tokenFile), false);

    // Helper restarts: fresh rotated token is sent and written at 0600.
    h.host.helper(true);
    await h.advance(0);
    const second = h.sent('control.listen')[1][1].token as string;
    assert.match(second, /^[0-9a-f]{64}$/);
    assert.notEqual(second, first);
    assert.equal(readFileSync(tokenFile, 'utf8'), second);
    if (shellPlatform() === 'mac') assert.equal(statSync(tokenFile).mode & 0o777, 0o600);

    // Host stops: token file is unlinked cleanly.
    await h.host.stop();
    assert.equal(existsSync(tokenFile), false);
  } finally { h.cleanup(); }
});

test('failed control.listen does not overwrite or unlink another running instance token file', async () => {
  const support = mkdtempSync(join(tmpdir(), 'cc-fail-'));
  const endpoint = controlEndpoint(support, 'mac', process.getuid?.() ?? 0);
  const tokenFile = controlTokenPath(endpoint);
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, 'existing-instance-token', { mode: 0o600 });
  const host = new ControlHost({
    helper: { request: async (op) => (op === 'control.listen' ? err('already_running') : ok({})) },
    endpoint,
    enabled: () => ({ read: true, act: true }),
    blacklist: () => NO_RULES,
    ownPids: () => [OWN],
    panelFocused: () => false,
    now: () => 1_763_539_200_000,
    sleep: async () => {},
    newId: () => 'id-1',
    log: () => {},
  });
  try {
    host.helper(true);
    await settle(40);
    assert.equal(readFileSync(tokenFile, 'utf8'), 'existing-instance-token');
    await host.stop();
    assert.equal(readFileSync(tokenFile, 'utf8'), 'existing-instance-token');
  } finally {
    rmSync(support, { recursive: true, force: true });
  }
});
