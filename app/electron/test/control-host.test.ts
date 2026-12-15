// The computer control host (src/main/control/host.ts): its request handling, on a fake
// platform helper that hands agentd's requests to the host as `control.request` events and returns the host's
// `control.respond` answers in agentd's place, and a fake clock. Nothing here observes, acts on or reads a real window.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import type { StreamEvent } from '../src/common/page.ts';
import type { BrowserWindow } from 'electron';
import { controlEndpoint } from '../src/common/agentd.ts';
import { i18n } from '../src/common/i18n.ts';
import { ControlHost } from '../src/main/control/host.ts';
import { ControlPanel } from '../src/main/control/panel.ts';
import { HelperSupervisor } from '../src/main/helper/supervisor.ts';
import { flushLogs } from '../src/main/log.ts';
import { computerUseOps } from '../src/main/ops/computer-use.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { settle, until } from './wait.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
const err = (code: string): HelperAnswer => ({ ok: false, error: { code } });
type Answer = HelperAnswer | ((params: Record<string, unknown>, signal?: AbortSignal, watcher?: string) => HelperAnswer | Promise<HelperAnswer>);
type Reply = { id: unknown; result?: Record<string, unknown>; error?: { code: string; message: string } };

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


async function setup(o: { helper?: Record<string, Answer>; enabled?: boolean; blacklist?: BlacklistRules } = {}) {
  const support = mkdtempSync(join(tmpdir(), 'cc-'));
  const endpoint = controlEndpoint(support, 'mac', process.getuid?.() ?? 0);
  let clock = 1_763_539_200_000;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const state = { enabled: o.enabled ?? true, blacklist: o.blacklist ?? NO_RULES };
  const requests: [string, Record<string, unknown>][] = [];
  const logs: string[] = [];
  let lastConn = 0;
  /** agentd's waiting requests by the helper's connection id. */
  const replies = new Map<number, (reply: Reply) => void>();
  let observed = 0, ids = 0;
  let host: ControlHost | null = null;
  const helper: Record<string, Answer> = {
    'apps.running': ok({ apps: APPS }),
    'windows.list': (p) => ok({ windows: WINDOWS.filter((w) => p.pid === undefined || w.pid === p.pid) }),
    'permissions.status': ok({ accessibility: 'granted', screenRecording: 'granted', microphone: 'denied', automation: 'notDetermined',
      inputMonitoring: 'granted' }),
    'permissions.request': ok({ state: 'granted' }),
    'input.watch': (p) => ok({ watching: p.enabled === true }),
    'control.observe': (p) => {
      observed += 1;
      const text = p.include_text === true;
      return ok({ snapshot_id: `o-t-${observed}`, target: { pid: p.pid, app_id: 'com.apple.TextEdit', window_id: p.window_id,
        bounds: WINDOWS[0].bounds, launched_at: 1000 },
      tree: text ? 'e0 window notes.txt\n\te1 text field To = write to a@b.com' : 'e0 window\n\te1 text field',
      mode: typeof p.previous === 'string' ? 'diff' : 'full', lines: 2, truncated: false,
      elements: [
        { element_id: 'e0', role: 'AXWindow', native_role: 'AXWindow', enabled: true, actions: [] },
        { element_id: 'e1', role: 'AXTextField', native_role: 'AXTextField', enabled: true, actions: ['AXPress'],
          bounds: { x: 10, y: 10, width: 100, height: 20 } },
      ],
      focused: 'e1', selected_text: text ? 'a@b.com' : null, pointer: null,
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
    enabled: () => state.enabled,
    blacklist: () => state.blacklist,
    ownPids: () => [OWN],
    now: () => clock,
    after: (ms, fn) => {
      const t = { at: clock + ms, fn, live: true };
      timers.push(t);
      return () => { t.live = false; };
    },
    newId: () => `id-${++ids}`,
    log: (line) => logs.push(line),
  });
  host.helper(true);
  const states: unknown[] = [];
  host.events.subscribe((e: StreamEvent) => states.push(JSON.parse(e.data)));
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
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= clock).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      due.fn();
      await settle(40);
    }
    await settle(40);
  };
  /** The user clicks the panel's grant buttons after a request showed the challenge. */
  const grant = async (...permissions: ('observation' | 'text' | 'image' | 'control')[]) => {
    for (const p of permissions) await host!.grant(p, host!.state.challenge);
    await settle(40);
  };
  /** A permission_required observe, the user's grants, then a fresh observe's snapshot id. */
  const granted = async (permissions: ('observation' | 'text' | 'image' | 'control')[], params: Record<string, unknown> = TARGET) => {
    const first = await ask('desktop_observe', params);
    assert.equal(first.error?.code, 'permission_required');
    await grant(...permissions);
    const again = await ask('desktop_observe', params);
    assert.ok(again.result, JSON.stringify(again));
    return again.result.snapshot_id as string;
  };
  const sent = (op: string) => requests.filter(([o]) => o === op);
  const cleanup = () => {
    void host!.stop();
    rmSync(support, { recursive: true, force: true });
  };
  return { host, ask, advance, grant, granted, sent, requests, states, logs, state, endpoint, helper, cleanup,
    get clock() { return clock; } };
}

test('start: control.listen on the endpoint; no input is watched before a grant', async () => {
  const h = await setup();
  try {
    assert.deepEqual(h.sent('control.listen')[0][1], { endpoint: h.endpoint });
    assert.deepEqual(h.sent('input.watch'), []);
  } finally { h.cleanup(); }
});

test('desktop_status: the switches, the grant of this session and the target app\'s windows without titles', async () => {
  const h = await setup();
  try {
    const r = await h.ask('desktop_status', { target: { bundle_id: 'com.apple.TextEdit' } });
    assert.deepEqual(r.result, { enabled: true, ax_trusted: true, screen_capture: true, session_granted: false, paused: false,
      permissions: [], input_monitor_ready: false, driver: 'endfield-native-ax-v1', actions: ['press', 'set_value', 'type', 'click', 'scroll'],
      windows: [{ window_id: 640, pid: 702, bundle_id: 'com.apple.TextEdit', bounds: WINDOWS[0].bounds }] });
    assert.equal((await h.ask('desktop_status', { target: {} })).error?.code, 'target_required');
    assert.equal((await h.ask('desktop_status', { target: { pid: OWN } })).error?.code, 'target_ambiguous');
  } finally { h.cleanup(); }
});

test('desktop_status while computer use is off: disabled, and the grant is revoked', async () => {
  const h = await setup();
  try {
    await h.granted(['observation']);
    h.state.enabled = false;
    const r = await h.ask('desktop_status');
    assert.equal(r.result?.enabled, false);
    assert.equal(r.result?.session_granted, false);
    assert.equal(h.host.state.phase, 'disabled');
    h.state.enabled = true;
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'permission_required');
  } finally { h.cleanup(); }
});

test('desktop_status while computer use is off lists no windows of the target', async () => {
  const h = await setup({ enabled: false });
  try {
    const r = await h.ask('desktop_status', { target: { bundle_id: 'com.apple.TextEdit' } });
    assert.equal(r.result?.enabled, false);
    assert.equal('windows' in r.result!, false);
    assert.deepEqual(h.sent('apps.running'), []);
    assert.deepEqual(h.sent('windows.list'), []);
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

test('without a grant nothing is observed: permission_required and the panel asks', async () => {
  const h = await setup();
  try {
    const r = await h.ask('desktop_observe', TARGET);
    assert.equal(r.error?.code, 'permission_required');
    assert.deepEqual(h.sent('control.observe'), []);
    assert.equal(h.host.state.phase, 'waitingPermission');
    assert.equal(h.host.state.targetApp, 'TextEdit');
    assert.deepEqual(h.host.state.scopeChips, ['窗口 640', '会话 s1', '10分钟']);
  } finally { h.cleanup(); }
});

test('the grant button without a request asks for one and grants nothing', async () => {
  const h = await setup();
  try {
    await h.grant('observation');
    assert.equal(h.host.state.action, '请先让会话请求指定窗口，再选择权限。');
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'permission_required');
  } finally { h.cleanup(); }
});

test('a click grants only the challenge the panel showed: a newer request\'s window is shown instead', async () => {
  const h = await setup();
  try {
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'permission_required');
    const shown = h.host.state.challenge;
    // Before the click reaches the main process another session's observe replaces the challenge.
    assert.equal((await h.ask('desktop_observe', { pid: 800, window_id: 77 }, { session_id: 's2' })).error?.code, 'permission_required');
    await h.host.grant('observation', shown);
    await h.advance(0);
    assert.equal((await h.ask('desktop_observe', { pid: 800, window_id: 77 }, { session_id: 's2' })).error?.code, 'permission_required');
    assert.equal(typeof shown, 'string');
    assert.notEqual(h.host.state.challenge, shown);
    assert.deepEqual([h.host.state.phase, h.host.state.targetApp, h.host.state.scopeChips[1]], ['waitingPermission', 'Notes', '会话 s2']);
    await h.host.grant('observation', h.host.state.challenge);
    await h.advance(0);
    assert.ok((await h.ask('desktop_observe', { pid: 800, window_id: 77 }, { session_id: 's2' })).result);
  } finally { h.cleanup(); }
});

test('observe after the grant: the helper reads, text only when granted, redacted', async () => {
  const h = await setup();
  try {
    const id = await h.granted(['observation']);
    assert.equal(id, 'o-t-1');
    assert.deepEqual(h.sent('control.observe')[0][1], { pid: 702, window_id: 640, include_text: false, include_image: false });
    const text = await h.ask('desktop_observe', { ...TARGET, include_text: true });
    assert.equal(text.error?.code, 'permission_required');
    assert.equal(h.sent('control.observe').length, 1);
    await h.grant('text');
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true });
    assert.equal(r.result?.tree, 'e0 window notes.txt\n\te1 text field To = write to [邮箱已遮蔽]');
    assert.equal(r.result?.selected_text, '[邮箱已遮蔽]');
    assert.equal(r.result?.expires_in_s, 60);
    assert.deepEqual(r.result?.target, { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, process_generation: 1000,
      bounds: WINDOWS[0].bounds });
    assert.equal(h.host.state.phase, 'ready');
    assert.deepEqual(h.states.at(-1), { granted: ['observation', 'text'], active: false });
  } finally { h.cleanup(); }
});

test('an image needs its own grant and forwards PNG or JPEG mime_type from helper', async () => {
  const h = await setup();
  try {
    await h.granted(['observation']);
    assert.equal((await h.ask('desktop_observe', { ...TARGET, include_image: true })).error?.code, 'permission_required');
    await h.grant('image');
    const r = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.deepEqual(r.result?.image, { mime_type: 'image/png', data: 'iVBORw0=' });
    h.helper['control.observe'] = (p) => ok({ snapshot_id: 'o-t-jpeg', target: { pid: p.pid, app_id: 'com.apple.TextEdit',
      window_id: p.window_id, bounds: WINDOWS[0].bounds, launched_at: 1000 }, tree: '', mode: 'full', lines: 0, truncated: false, elements: [],
      ...(p.include_image === true && { image: { format: 'jpeg', width: 1, height: 1, data: '/9j/4AAQ' } }) });
    const jpg = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.deepEqual(jpg.result?.image, { mime_type: 'image/jpeg', data: '/9j/4AAQ' });
  } finally { h.cleanup(); }
});

test('observe passes the last live snapshot as previous and returns the helper\'s tree fields as they came', async () => {
  const h = await setup();
  try {
    const first = await h.granted(['observation']);
    const r = await h.ask('desktop_observe', TARGET);
    assert.deepEqual(h.sent('control.observe')[1][1], { pid: 702, window_id: 640, include_text: false, include_image: false, previous: first });
    assert.deepEqual(r.result, { snapshot_id: 'o-t-2', target: { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640,
      process_generation: 1000, bounds: WINDOWS[0].bounds }, tree: 'e0 window\n\te1 text field', mode: 'diff', lines: 2, truncated: false,
    elements: [{ element_id: 'e0', role: 'AXWindow', enabled: true, actions: [] },
      { element_id: 'e1', role: 'AXTextField', enabled: true, bounds: { x: 10, y: 10, width: 100, height: 20 }, actions: ['AXPress'] }],
    focused: 'e1', selected_text: null, pointer: null, expires_in_s: 60 });
    await h.advance(60_000);
    await h.ask('desktop_observe', TARGET);
    assert.equal('previous' in h.sent('control.observe')[2][1], false, 'an expired snapshot is not a base for a diff');
  } finally { h.cleanup(); }
});

test('a system permission that does not apply (Windows) counts as given: the grants go through', async () => {
  const h = await setup({ helper: { 'permissions.status': ok({ accessibility: 'notApplicable', screenRecording: 'notApplicable',
    microphone: 'granted', automation: 'notApplicable', inputMonitoring: 'notApplicable' }) } });
  try {
    await h.granted(['observation', 'image']);
    assert.deepEqual(h.sent('permissions.request'), []);
    const r = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.deepEqual(r.result?.image, { mime_type: 'image/png', data: 'iVBORw0=' });
  } finally { h.cleanup(); }
});

test('act: needs the control grant, sends the checked action, spends one of 20', async () => {
  const h = await setup();
  try {
    let id = await h.granted(['observation']);
    const refused = await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' });
    assert.equal(refused.error?.code, 'permission_required');
    assert.deepEqual(h.sent('control.act'), []);
    await h.grant('control');
    for (let i = 0; i < 20; i += 1) {
      id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
      const r = await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' });
      assert.match(r.result?.action_id as string, /^id-\d+$/);
      assert.deepEqual(r.result, { action_id: r.result?.action_id, effect: 'unverifiable', verified: false, requires_fresh_observation: true,
        target: { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, process_generation: 1000, bounds: WINDOWS[0].bounds } });
      await h.advance(300);
    }
    assert.deepEqual(h.sent('control.act')[0][1], { snapshot_id: 'o-t-2', action: 'press', element_id: 'e1' });
    id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'permission_required');
    assert.equal(h.sent('control.act').length, 20);
  } finally { h.cleanup(); }
});

test('act: an old snapshot is stale after an action, and acts are 250 ms apart', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 10, y: 10 })).result);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 10, y: 10 })).error?.code, 'stale_snapshot');
    const next = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal((await h.ask('desktop_act', { snapshot_id: next, action: 'click', x: 10, y: 10 })).error?.code, 'action_cooldown');
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('act: a text write needs the text grant and keeps the remaining control budget', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    let id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'set_value', element_id: 'e1', text: 'hi' })).error?.code,
      'permission_required');
    await h.grant('text');
    id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'set_value', element_id: 'e1', text: 'hi' });
    assert.equal(r.result?.effect, 'confirmed');
    assert.equal(r.result?.verified, true);
    await h.advance(300);
    id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).result);
    assert.equal(h.sent('control.act').length, 2);
  } finally { h.cleanup(); }
});

test('act: a failed control.act does not consume the action budget', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    h.helper['control.act'] = () => err('action_refused');
    for (let i = 0; i < 20; i += 1) {
      const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
      assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'action_refused');
    }
    h.helper['control.act'] = () => ok({ effect: 'unverifiable' });
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).result);
  } finally { h.cleanup(); }
});

test('act: bad points and elements are refused before the helper', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    let id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 801, y: 1 })).error?.code, 'invalid_point');
    id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e7' })).error?.code, 'element_required');
    assert.deepEqual(h.sent('control.act'), []);
    assert.equal(h.host.state.phase, 'failed');
  } finally { h.cleanup(); }
});

for (const [lng, shown] of [['en', 'The point must be inside the allowed window'], ['ja', '座標は許可されたウィンドウ内でなければなりません']]) {
  test(`a refused act: the panel says why in ${lng}, agentd still reads Chinese`, async () => {
    await i18n.changeLanguage(lng);
    const h = await setup();
    try {
      await h.granted(['observation', 'control']);
      const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
      const r = await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 801, y: 1 });
      assert.equal(r.error?.message, '坐标必须位于已授权窗口范围内');
      assert.deepEqual([h.host.state.phase, h.host.state.action], ['failed', shown]);
    } finally {
      h.cleanup();
      await i18n.changeLanguage('zh-Hans');
    }
  });
}

test('the control grant runs out after 120 s and the task grant after 600 s', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    await h.advance(121_000);
    assert.equal(h.host.state.phase, 'waitingPermission');
    assert.equal(h.host.state.action, '本次操作授权已用完或已过期，需要重新允许');
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'permission_required');
    await h.advance(480_000);
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'permission_required');
    assert.deepEqual(h.sent('control.act'), []);
  } finally { h.cleanup(); }
});

test('a snapshot older than 60 s is stale', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    await h.advance(60_000);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'stale_snapshot');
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
    await h.granted(['observation']);
    h.state.blacklist = parseBlacklist({ mode: 'deny', title_patterns: ['^notes\\.txt$'] });
    const r = await h.ask('desktop_observe', TARGET);
    assert.equal(r.error?.code, 'blacklisted');
    assert.equal(r.error?.message, '此窗口标题被排除');
    assert.equal(h.sent('control.observe').length, 1);
  } finally { h.cleanup(); }
});

test('a window whose title is not readable is not observed while the blacklist has title rules', async () => {
  // windows.list's CG titles are null without Screen Recording; the AX observation would still read the window.
  const untitled = (p: Record<string, unknown>) => ok({ windows: WINDOWS.filter((w) => w.pid === p.pid).map((w) => ({ ...w, title: null })) });
  const h = await setup({ helper: { 'windows.list': untitled } });
  try {
    await h.granted(['observation', 'text']);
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
    await h.granted(['observation', 'text', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    h.state.blacklist = parseBlacklist({ mode: 'deny', title_patterns: ['^notes\\.txt$'] });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'blacklisted');
    assert.equal((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_value: 'hello' })).error?.code, 'blacklisted');
    assert.deepEqual([h.sent('control.act'), h.sent('control.read')], [[], []]);
  } finally { h.cleanup(); }
});

test('an app blacklisted after the grant is not acted on', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    h.state.blacklist = parseBlacklist({ mode: 'deny', app_names: ['TextEdit'] });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'blacklisted');
    assert.deepEqual(h.sent('control.act'), []);
  } finally { h.cleanup(); }
});

test('a moved window is target_changed only for coordinate actions, not element actions', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    h.helper['windows.list'] = ok({ windows: [{ ...WINDOWS[0], bounds: { ...WINDOWS[0].bounds, x: 5 } }] });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'click', x: 10, y: 10 })).error?.code, 'target_changed');
    assert.deepEqual(h.sent('control.act'), []);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).result?.effect, 'unverifiable');
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('Stop revokes at once: an act waiting on the helper sends nothing after it', async () => {
  let release: () => void = () => {};
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    h.helper['windows.list'] = (p) => new Promise((resolve) => {
      release = () => resolve(ok({ windows: WINDOWS.filter((w) => w.pid === p.pid) }));
    });
    const before = h.sent('windows.list').length;
    const acting = h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' });
    for (let i = 0; i < 50 && h.sent('windows.list').length === before; i += 1) await new Promise((r) => setTimeout(r, 5));
    void h.host.stopControl();
    release();
    assert.equal((await acting).error?.code, 'stopped');
    assert.deepEqual(h.sent('control.act'), []);
    await h.advance(0);
    assert.equal(h.host.state.phase, 'paused');
    assert.equal(h.host.state.action, '已停止；需要重新授权才可继续');
    assert.deepEqual(h.states.at(-1), { granted: [], active: false });
  } finally { h.cleanup(); }
});

for (const [name, interrupt] of [
  ['Stop', (h: Awaited<ReturnType<typeof setup>>) => void h.host.stopControl()],
  ['the user\'s input', (h: Awaited<ReturnType<typeof setup>>) => h.host.event('input.activity', { kind: 'key' })],
  ['desktop_cancel', (h: Awaited<ReturnType<typeof setup>>) => void h.ask('desktop_cancel')],
  ['revoking a permission', (h: Awaited<ReturnType<typeof setup>>) => void h.host.grant('observation', h.host.state.challenge)],
] as const) {
  test(`${name} while control.act is at the helper cancels it there, and its late success is not one`, async () => {
    const h = await setup();
    let signal: AbortSignal | undefined, release: () => void = () => {};
    try {
      await h.granted(['observation', 'control']);
      const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
      h.helper['control.act'] = (_p, s) => {
        signal = s;
        return new Promise((resolve) => { release = () => resolve(ok({ effect: 'unverifiable' })); });
      };
      const acting = h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' });
      for (let i = 0; i < 50 && h.sent('control.act').length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
      interrupt(h);
      await settle(40);
      release();
      assert.equal((await acting).error?.code, 'stopped');
      assert.equal(signal?.aborted, true);
    } finally {
      release();
      h.cleanup();
    }
  });
}

test('revoking a granted permission from the panel takes effect for the next request', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    await h.grant('control');
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal(h.host.state.permissions.control, 'off');
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'permission_required');
    assert.deepEqual(h.sent('control.act'), []);
  } finally { h.cleanup(); }
});

test('the user\'s own input pauses the task; acts are user_paused until 继续, then need a fresh observation', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    h.host.event('input.activity', { kind: 'key' });
    await h.advance(0);
    assert.equal(h.host.state.phase, 'paused');
    assert.equal(h.host.state.canResume, true);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'user_paused');
    await h.host.resume();
    assert.equal(h.host.state.phase, 'ready');
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'stale_snapshot');
    const next = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.ok((await h.ask('desktop_act', { snapshot_id: next, action: 'press', element_id: 'e1' })).result);
  } finally { h.cleanup(); }
});

test('a second 继续 right after the first keeps the grant it resumed', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    h.host.event('input.activity', { kind: 'key' });
    await h.advance(0);
    const phases: string[] = [];
    h.host.onPanel = (s) => phases.push(s.phase);
    await Promise.all([h.host.resume(), h.host.resume()]);
    assert.deepEqual(phases, ['ready']);
    assert.deepEqual(h.states.at(-1), { granted: ['observation', 'control'], active: false });
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).result);
  } finally { h.cleanup(); }
});

test('without the input monitor nothing is acted on; retrying dynamically succeeds once input.watch works', async () => {
  let watchOk = false;
  const h = await setup({ helper: { 'input.watch': () => (watchOk ? ok({ watching: true }) : err('permission_denied')) } });
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    const fail = await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' });
    assert.equal(fail.error?.code, 'input_monitor_unavailable');
    assert.ok(!(fail.error?.message ?? '').includes('重启'));
    assert.deepEqual(h.sent('control.act'), []);
    watchOk = true;
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).result);
  } finally { h.cleanup(); }
});

test('a grant holds the input monitor: another watcher stopping (the character hidden) leaves it on, as desktop_status says', async () => {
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
      await h.granted(['observation', 'control']);
      await supervisor.request('input.watch', { enabled: false }, undefined, 'mouse');
      assert.equal(await watching(), true);
      assert.equal((await h.ask('desktop_status')).result?.input_monitor_ready, true);
      const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
      assert.ok((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).result);
      // The grant given back, nobody watches.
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

test('mouse_up does not trigger userIntervened', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    h.host.event('input.activity', { kind: 'mouse_up' });
    await h.advance(0);
    assert.ok((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).result);
  } finally { h.cleanup(); }
});

test('another session is desktop_busy while one holds the grant', async () => {
  const h = await setup();
  try {
    await h.granted(['observation']);
    const r = await h.ask('desktop_observe', TARGET, { session_id: 's2' });
    assert.equal(r.error?.code, 'desktop_busy');
  } finally { h.cleanup(); }
});

test('verify: reads the element and compares, after the text grant', async () => {
  const h = await setup();
  try {
    await h.granted(['observation']);
    let id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.deepEqual((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1' })).result,
      { effect: 'unknown', verified: false, reason: '需要明确预期值或标题' });
    assert.equal((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_value: 'hello' })).error?.code,
      'permission_required');
    await h.grant('text');
    id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.deepEqual((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_value: 'hello' })).result,
      { effect: 'confirmed', verified: true });
    assert.equal(h.host.state.phase, 'completed');
    assert.deepEqual((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e1', expected_title: 'From' })).result,
      { effect: 'unsatisfied', verified: false });
    assert.equal((await h.ask('desktop_verify', { snapshot_id: id, element_id: 'e9', expected_value: 'x' })).error?.code, 'element_required');
    assert.deepEqual(h.sent('control.read')[0][1], { snapshot_id: id, element_id: 'e1' });
  } finally { h.cleanup(); }
});

test('the helper not running: native_error, and the panel says the tool did not finish', async () => {
  const h = await setup();
  try {
    h.helper['apps.running'] = err('helper_exited');
    const r = await h.ask('desktop_observe', TARGET);
    assert.deepEqual(r.error, { code: 'native_error', message: '桌面控制组件执行失败', retryable: false });
    assert.equal(h.host.state.phase, 'failed');
    assert.ok(h.logs.some((l) => l.includes('apps.running failed code=helper_exited')));
  } finally { h.cleanup(); }
});

test('a helper timeout in an act is native_error and the action is not retried', async () => {
  const h = await setup({ helper: { 'control.act': err('helper_timeout') } });
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'native_error');
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

test('an act that timed out at the helper may have acted: its snapshot is stale and it spends one of 20', async () => {
  const h = await setup({ helper: { 'control.act': err('helper_timeout') } });
  try {
    await h.granted(['observation', 'control']);
    let id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'native_error');
    await h.advance(300);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'stale_snapshot');
    h.helper['control.act'] = () => ok({ effect: 'unverifiable' });
    for (let i = 0; i < 19; i += 1) {
      id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
      assert.ok((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).result);
      await h.advance(300);
    }
    id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'permission_required');
  } finally { h.cleanup(); }
});

test('helper failures come back as the control error codes', async () => {
  const h = await setup({ helper: { 'control.observe': err('permission_denied') } });
  try {
    await h.ask('desktop_observe', TARGET);
    await h.grant('observation');
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'ax_permission_required');
  } finally { h.cleanup(); }
});

test('wait_for_permission: the observe waits for the grant, then answers', async () => {
  const h = await setup();
  try {
    const waiting = h.ask('desktop_observe', TARGET, { wait_for_permission: true });
    for (let i = 0; i < 50 && h.host.state.phase !== 'waitingPermission'; i += 1) await new Promise((r) => setTimeout(r, 5));
    await h.grant('observation');
    const r = await waiting;
    assert.equal(r.result?.snapshot_id, 'o-t-1');
  } finally { h.cleanup(); }
});

test('wait_for_permission times out after 180 s', async () => {
  const h = await setup();
  try {
    const waiting = h.ask('desktop_observe', TARGET, { wait_for_permission: true });
    for (let i = 0; i < 50 && h.host.state.phase !== 'waitingPermission'; i += 1) await new Promise((r) => setTimeout(r, 5));
    await h.advance(179_000);
    await h.advance(1_000);
    assert.deepEqual((await waiting).error, { code: 'permission_timeout', message: '等待授权超时；请重新发起任务' });
    assert.deepEqual(h.sent('control.observe'), []);
  } finally { h.cleanup(); }
});

test('wait_for_resume: a paused act is never replayed; after 继续 it asks for a fresh observation', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    await h.host.userIntervened();
    const waiting = h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' }, { wait_for_resume: true });
    await new Promise((r) => setTimeout(r, 30));
    await h.host.resume();
    assert.deepEqual((await waiting).error, { code: 'stale_snapshot', message: '已继续；请重新观察窗口后再决定操作' });
    assert.deepEqual(h.sent('control.act'), []);
  } finally { h.cleanup(); }
});

test('desktop_cancel stops the session at once; another session cannot cancel it', async () => {
  const h = await setup();
  try {
    await h.granted(['observation']);
    assert.equal((await h.ask('desktop_cancel', {}, { session_id: 's2' })).error?.code, 'session_not_granted');
    assert.deepEqual((await h.ask('desktop_cancel')).result, { cancelled: true, cleanup_pending: true });
    await h.advance(0);
    assert.equal(h.host.state.action, '任务已取消');
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'permission_required');
  } finally { h.cleanup(); }
});

test('desktop_release gives the grant back without leaving it stopped', async () => {
  const h = await setup();
  try {
    await h.granted(['observation']);
    assert.deepEqual((await h.ask('desktop_release', {}, { session_id: 's2' })).result, { released: false });
    assert.deepEqual((await h.ask('desktop_release')).result, { released: true });
    assert.equal(h.host.state.phase, 'ready');
    assert.equal((await h.ask('desktop_status')).result?.session_granted, false);
  } finally { h.cleanup(); }
});

test('bad requests: unknown methods, missing sessions, computer use off', async () => {
  const h = await setup();
  try {
    assert.equal((await h.ask('desktop_drag')).error?.code, 'unknown_method');
    assert.equal((await h.ask('desktop_status', {}, { session_id: '' })).error?.code, 'invalid_request');
    h.state.enabled = false;
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'disabled');
    assert.deepEqual(h.sent('apps.running'), []);
  } finally { h.cleanup(); }
});

test('a new helper is asked for the endpoint again, and old snapshots are dropped', async () => {
  const h = await setup();
  try {
    await h.granted(['observation', 'control']);
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    h.host.helper(false);
    h.host.helper(true);
    await h.advance(0);
    assert.equal(h.sent('control.listen').length, 2);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' })).error?.code, 'stale_snapshot');
  } finally { h.cleanup(); }
});

test('a request of a helper that went ends without an answer, and never answers the new helper\'s same conn', async () => {
  const h = await setup();
  try {
    const request = { id: 'old', method: 'desktop_observe', session_id: 's1', params: TARGET, wait_for_permission: true };
    let ended = false;
    void h.host.serve(1, request).then(() => { ended = true; });
    for (let i = 0; i < 50 && h.host.state.phase !== 'waitingPermission'; i += 1) await new Promise((r) => setTimeout(r, 5));
    h.host.helper(false);
    h.host.helper(true);
    await h.advance(0);
    assert.equal(ended, true);
    await h.grant('observation');
    await h.advance(0);
    assert.deepEqual(h.sent('control.respond'), []);
  } finally { h.cleanup(); }
});

test('computerUse.state, computerUse.stop and computerUse.onState over the host', async () => {
  assert.throws(() => computerUseOps({} as OpsContext)['computerUse.state']([], {} as never), /not_implemented/);
  const h = await setup();
  try {
    const ops = computerUseOps({ computerUse: h.host } as unknown as OpsContext);
    assert.equal(ops['computerUse.grant'], undefined);
    await h.granted(['observation']);
    assert.deepEqual(ops['computerUse.state']([], {} as never), { granted: ['observation'], active: false });
    const pushed: StreamEvent[] = [];
    const page = { generation: 1, subscribe: (_g: number, _op: string, _id: number, source: { subscribe: (f: (e: StreamEvent) => void, r: () => void) => unknown }) => {
      source.subscribe((e) => pushed.push(e), () => {});
    } };
    ops['computerUse.onState']([7], page as never);
    assert.equal(ops['computerUse.stop']([], {} as never), null);
    await h.advance(0);
    assert.deepEqual(pushed.map((e) => [e.event, JSON.parse(e.data)]), [['state', { active: false, granted: [] }]]);
  } finally {
    h.cleanup();
  }
});

test('the panel: waiting for a choice, the page grants, agentd acts, the page stops', async () => {
  const h = await setup();
  try {
    const shown: string[] = [];
    const win = {
      webContents: { id: 9, isDestroyed: () => false, send: () => {}, on: () => {} }, on: () => {}, loadURL: async () => {},
      isDestroyed: () => false, showInactive: () => shown.push('show'), hide: () => shown.push('hide'), setBounds: () => {}, destroy: () => {},
    };
    let panelOps: ReadonlyMap<string, (args: unknown[], page: never) => unknown> = new Map();
    const panel = new ControlPanel({
      host: h.host, url: 'agentic-complex-ui://app/stack.html#/computer', makeWindow: () => win as unknown as BrowserWindow,
      toDip: (r) => ({ x: r.x, y: r.y, width: r.w, height: r.h }), body: () => null,
      screens: () => [{ id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } }],
      mouse: () => ({ x: 0, y: 0 }), webDesktop: () => false,
      register: (_c, _p, m) => { panelOps = m; }, unregister: () => {},
      baseOps: new Map(Object.entries(computerUseOps({ computerUse: h.host } as unknown as OpsContext))),
    });
    const raises: boolean[] = [];
    h.host.onPanel = (s, raise) => {
      raises.push(raise);
      panel.present(s, raise);
    };
    const click = (op: string, ...args: unknown[]) => panelOps.get(op)!(args, {} as never);

    const first = await h.ask('desktop_observe', TARGET);
    assert.equal(first.error?.code, 'permission_required');
    assert.deepEqual([panel.isShown, h.host.state.phase, h.host.state.showsPermissionChoices], [true, 'waitingPermission', true]);
    click('computerUse.grant', ['observation', 'control'], h.host.state.challenge);
    // The click marks the choice pending in place, never raising the panel (ComputerUsePanelModel.beginGrant).
    assert.deepEqual(h.host.state.pendingGrants, ['observation', 'control']);
    assert.deepEqual(raises.slice(-2), [false, false]);
    await h.advance(0);
    assert.deepEqual(h.states.at(-1), { granted: ['observation', 'control'], active: false });
    const id = (await h.ask('desktop_observe', TARGET)).result!.snapshot_id as string;
    const act = await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e1' });
    assert.equal(act.result?.effect, 'unverifiable');
    assert.equal(h.host.state.phase, 'verifying');

    click('computerUse.stop');
    await h.advance(0);
    assert.deepEqual([h.host.state.phase, h.host.state.action, panel.isShown], ['paused', '已停止；需要重新授权才可继续', true]);
    const again = await h.ask('desktop_observe', TARGET);
    assert.equal(again.error?.code, 'permission_required');
    click('computerUse.dismiss');
    await h.advance(0);
    assert.deepEqual([h.host.state.action, panel.isShown, shown.at(-1)], ['已收起并停止电脑操作', false, 'hide']);
  } finally {
    h.cleanup();
  }
});

test('the host publishes display text, and a release updates the panel without raising it', async () => {
  const name = `Text   ${'A'.repeat(60)}`;
  const h = await setup({ helper: { 'apps.running': ok({ apps: [{ ...APPS[0], name }] }) } });
  try {
    const raises: boolean[] = [];
    h.host.onPanel = (_s, raise) => raises.push(raise);
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'permission_required');
    // displayState: whitespace runs as one space, 48 code points and an ellipsis.
    assert.equal(h.host.state.targetApp, `Text ${'A'.repeat(43)}…`);
    assert.equal(raises.at(-1), true);
    assert.deepEqual((await h.ask('desktop_release')).result, { released: false });
    assert.deepEqual([h.host.state.phase, raises.at(-1)], ['ready', false]);
  } finally {
    h.cleanup();
  }
});
