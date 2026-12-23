// The computer control host (src/main/control/host.ts): its request handling, on a fake
// platform helper that hands agentd's requests to the host as `control.request` events and returns the host's
// `control.respond` answers in agentd's place, and a fake clock. Nothing here observes, acts on or reads a real window.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import { type FakeAnswer, SECURE_READINGS, secureAnswers } from './fake-helper.ts';
import type { StreamEvent } from '../src/common/page.ts';
import { controlEndpoint } from '../src/common/agentd.ts';
import { type ControlTarget, controlTokenPath } from '../src/common/computer-control.ts';
import { i18n } from '../src/common/i18n.ts';
import { ControlHost } from '../src/main/control/host.ts';
import { HelperSupervisor } from '../src/main/helper/supervisor.ts';
import { flushLogs } from '../src/main/log.ts';
import { shellPlatform } from '../src/main/platform/index.ts';
import { settle, until } from './wait.ts';
import type { HelperOp } from '../src/main/helper/ops.generated.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });
type Answer = FakeAnswer | ((params: Record<string, unknown>, signal?: AbortSignal, watcher?: string) => FakeAnswer | Promise<FakeAnswer>);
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
    if (op === 'hello') send({ id, ok: true, result: { protocol: 1, platform: 'macos', helper_version: 'fake', os_version: 'x', arch: 'arm64', pid: process.pid, ops: [], events: [] } });
    else if (op === 'input.watch') { on = params.enabled === true; send({ id, ok: true, result: { watching: on } }); }
    else if (op === 'watching') send({ id, ok: true, result: { watching: on } });
    else if (op === 'shutdown') { send({ id, ok: true, result: {} }); process.exit(0); }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

async function setup(o: { helper?: Record<string, Answer>; plugins?: { read: boolean; act: boolean; images: boolean }; blacklist?: BlacklistRules;
  sharedCrop?: (target: ControlTarget) => Promise<string | null> } = {}) {
  const support = mkdtempSync(join(tmpdir(), 'cc-'));
  const endpoint = controlEndpoint(support, 'mac', process.getuid?.() ?? 0);
  let clock = 1_763_539_200_000;
  const state = { plugins: o.plugins ?? { read: true, act: true, images: true }, blacklist: o.blacklist ?? NO_RULES, panel: false };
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
    sharedCrop: o.sharedCrop,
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

test('discovery reads the live switches without asking for permissions, window metadata or an input watch', async () => {
  const h = await setup();
  try {
    const start = h.requests.length;
    const switches = async () => (await h.ask('desktop_status', { switches_only: true })).result;
    assert.deepEqual(await switches(), { enabled: true, reading: true });
    h.state.plugins = { read: true, act: false, images: true };
    assert.deepEqual(await switches(), { enabled: false, reading: true });
    assert.equal(h.requests.slice(start).some(([name]) => name !== 'control.respond'), false);
    await h.observe();
    assert.deepEqual(new Set(h.sent('apps.running').map(([, p]) => p.pid)), new Set([TARGET.pid]));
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
    assert.equal(r.result?.tree, 'e0 window notes.txt\n\te1 text field To = write to [已遮蔽:邮箱]');
    assert.equal(r.result?.selected_text, '[已遮蔽:邮箱]');
    assert.deepEqual(r.result?.image, { mime_type: 'image/png', data: 'iVBORw0=' });
    assert.equal(r.result?.expires_in_s, 60);
    assert.deepEqual(r.result?.target, { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, process_generation: 1000,
      bounds: WINDOWS[0].bounds });
    const act = await h.ask('desktop_act', { snapshot_id: 'o-t-1', action: 'set_value', element_id: 'e1', text: 'hi' });
    assert.deepEqual([act.result?.effect, act.result?.verified], ['confirmed', true]);
    assert.deepEqual(h.sent('control.act')[0][1], { snapshot_id: 'o-t-1', action: 'set_value', element_id: 'e1', text: 'hi' });
    assert.deepEqual(h.sent('permissions.request'), []);
    assert.ok(!h.phases.includes('waitingPermission'), h.phases.join());
    assert.deepEqual(h.states.at(-1), { granted: ['observation', 'text', 'image', 'control'], active: true });
  } finally { h.cleanup(); }
});

test('screen reading alone: observe and verify go through, an act is refused as off and names where to turn it on', async () => {
  const h = await setup({ plugins: { read: true, act: false, images: true } });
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
  const h = await setup({ plugins: { read: false, act: false, images: true } });
  try {
    const r = await h.ask('desktop_observe', TARGET);
    assert.deepEqual(r.error, { code: 'disabled', message: '「屏幕识读」与「电脑操作」均未开启：请在「功能」页开启其中至少一项', retryable: false });
    assert.equal((await h.ask('desktop_act', { snapshot_id: 'o-t-1', ...PRESS })).error?.code, 'disabled');
    assert.equal((await h.ask('desktop_verify', { snapshot_id: 'o-t-1', element_id: 'e1' })).error?.code, 'disabled');
    assert.deepEqual([h.sent('apps.running'), h.sent('control.observe'), h.sent('permissions.request')], [[], [], []]);
    assert.ok(!h.phases.includes('waitingPermission'), h.phases.join());
  } finally { h.cleanup(); }
});

test('with 附带截图 off an observe that asks for the image gives the controls alone and says why, turned off during the read too', async () => {
  const off = { read: true, act: true, images: false };
  const h = await setup({ plugins: off });
  try {
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true, include_image: true });
    assert.equal(h.sent('control.observe')[0][1].include_image, false);
    assert.equal(r.result?.tree, 'e0 window notes.txt\n\te1 text field To = write to [已遮蔽:邮箱]');
    assert.deepEqual([r.result?.image, r.result?.image_withheld], [undefined, 'screenshots_off']);
    assert.equal('image_withheld' in (await h.ask('desktop_observe', TARGET)).result!, false);
    assert.deepEqual(h.states.at(-1), { granted: ['observation', 'text', 'control'], active: false });
    h.state.plugins = { ...off, images: true };
    const observe = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer;
    h.helper['control.observe'] = (p) => { h.state.plugins = off; return observe(p); };
    const raced = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.deepEqual([raced.result?.image, raced.result?.image_withheld], [undefined, 'screenshots_off']);
  } finally { h.cleanup(); }
});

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

/** A window the user shares on screen: its picture is cut out of her shared desktop at the frame the host asks for. */
function sharing() {
  const asked: ControlTarget[] = [];
  const hooks = { onCrop: () => {} };
  return { asked, hooks, crop: async (target: ControlTarget) => { asked.push(target); hooks.onCrop(); return 'shared-crop-pixels'; } };
}

test('with 附带截图 off a window she is sharing gives its picture, cut at that window\'s own frame, and only when asked', async () => {
  const shared = sharing();
  const h = await setup({ plugins: { read: true, act: true, images: false }, sharedCrop: shared.crop });
  try {
    assert.equal((await h.ask('desktop_observe', TARGET)).result?.image, undefined);
    assert.deepEqual(shared.asked, []);
    const r = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.deepEqual([r.result?.image, r.result?.image_withheld], [{ mime_type: 'image/png', data: 'shared-crop-pixels' }, undefined]);
    // A crop at any other frame or window would hand the model pixels of whatever else is on screen there.
    const frame = { bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, launchedAt: 1000, frame: WINDOWS[0].bounds };
    // Cut once to know the helper needs no picture, again after the walk, and asked once more that the share still holds as the result goes back.
    assert.deepEqual(shared.asked, [frame, frame, frame]);
    assert.equal(h.sent('control.observe').at(-1)![1].include_image, false, 'the helper takes no picture of its own');
    for (const sensitive of [true, undefined]) {
      h.helper['control.observe'] = () => ok({ snapshot_id: 'blocked', image_sensitive: sensitive });
      const refused = await h.ask('desktop_observe', { ...TARGET, include_image: true });
      assert.equal(refused.error?.code, 'secure_input');
      assert.ok(!JSON.stringify(refused).includes('shared-crop-pixels'));
    }
  } finally { h.cleanup(); }
});

for (const images of [false, true]) {
  test(`with 附带截图 ${images ? 'on' : 'off'} a share that stops during the read gives no picture of the window and says so; one still on gives it`, async () => {
    let live = true;
    const h = await setup({ plugins: { read: true, act: true, images }, sharedCrop: async () => live ? 'shared-crop-pixels' : null });
    try {
      const walk = h.helper['control.observe'] as Exclude<Answer, FakeAnswer>;
      h.helper['control.observe'] = (p, signal, watcher) => { live = false; return walk(p, signal, watcher); };
      const stopped = await h.ask('desktop_observe', { ...TARGET, include_image: true });
      assert.equal(stopped.result?.image, undefined);
      assert.equal(stopped.result?.image_withheld, 'screenshots_off');
      assert.ok(!JSON.stringify(stopped).includes('shared-crop-pixels'));
      live = true;
      h.helper['control.observe'] = walk;
      const shared = await h.ask('desktop_observe', { ...TARGET, include_image: true });
      assert.deepEqual([shared.result?.image, shared.result?.image_withheld], [{ mime_type: 'image/png', data: 'shared-crop-pixels' }, undefined]);
      // The share stops after the second cut, while the window is found again.
      const list = h.helper['windows.list'] as Exclude<Answer, FakeAnswer>;
      h.helper['control.observe'] = (p, signal, watcher) => {
        h.helper['windows.list'] = (q, s, w) => { live = false; return list(q, s, w); };
        return walk(p, signal, watcher);
      };
      const late = await h.ask('desktop_observe', { ...TARGET, include_image: true });
      assert.deepEqual([late.result?.image, late.result?.image_withheld], [undefined, 'screenshots_off']);
      assert.ok(!JSON.stringify(late).includes('shared-crop-pixels'));
    } finally { h.cleanup(); }
  });
}

test('a shared window whose picture changed during the control walk goes out only after another walk finds nothing sensitive', async () => {
  const crops = ['before-walk-pixels', 'after-walk-pixels'];
  let walked = false, sensitive: unknown[] = [];
  const h = await setup({ plugins: { read: true, act: true, images: false }, sharedCrop: async () => crops[walked ? 1 : 0] });
  const walk = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer & { ok: true };
  h.helper['control.observe'] = (p) => {
    walked = true;
    return ok({ ...walk(p).result, image_sensitive: sensitive.length > 0 ? sensitive.shift() : false });
  };
  const look = () => {
    walked = false;
    return h.ask('desktop_observe', { ...TARGET, include_image: true });
  };
  try {
    for (const second of [true, undefined]) {
      sensitive = [false, second];
      const refused = await look();
      assert.equal(refused.error?.code, 'secure_input', String(second));
      assert.ok(!JSON.stringify(refused).includes('-pixels'));
    }
    sensitive = [false, false];
    const walks = h.sent('control.observe').length;
    assert.deepEqual((await look()).result?.image, { mime_type: 'image/png', data: 'after-walk-pixels' });
    assert.equal(h.sent('control.observe').length, walks + 2);
    assert.equal(h.sent('control.observe').at(-1)![1].include_image, false);
    crops[1] = crops[0];
    assert.deepEqual((await look()).result?.image, { mime_type: 'image/png', data: 'before-walk-pixels' });
    assert.equal(h.sent('control.observe').length, walks + 3, 'an unchanged picture needs no second walk');
  } finally { h.cleanup(); }
});

test('a shared window that is blacklisted, or blacklisted during the read, gives no picture and is not cut out', async () => {
  const shared = sharing();
  const notes = parseBlacklist({ mode: 'deny', title_patterns: ['^notes\\.txt$'] });
  const h = await setup({ plugins: { read: true, act: true, images: false }, blacklist: notes, sharedCrop: shared.crop });
  try {
    const r = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.equal(r.error?.code, 'blacklisted');
    assert.deepEqual([shared.asked, h.sent('control.observe')], [[], []]);
    h.state.blacklist = NO_RULES;
    shared.hooks.onCrop = () => { h.state.blacklist = notes; };
    const raced = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.equal(raced.error?.code, 'blacklisted');
    assert.ok(!JSON.stringify(raced).includes('shared-crop-pixels'));
  } finally { h.cleanup(); }
});

test('a shared window moved or resized during the read is target_changed: its crop may show another window', async () => {
  const shared = sharing();
  const h = await setup({ plugins: { read: true, act: true, images: false }, sharedCrop: shared.crop });
  try {
    for (const bounds of [{ ...WINDOWS[0].bounds, x: 5 }, { ...WINDOWS[0].bounds, height: 300 }]) {
      h.helper['windows.list'] = ok({ windows: WINDOWS });
      shared.hooks.onCrop = () => { h.helper['windows.list'] = ok({ windows: [{ ...WINDOWS[0], bounds }] }); };
      const r = await h.ask('desktop_observe', { ...TARGET, include_image: true });
      assert.equal(r.error?.code, 'target_changed', JSON.stringify(bounds));
      assert.ok(!JSON.stringify(r).includes('shared-crop-pixels'));
    }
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
async function timed(focus: FakeAnswer = ok({ focus: null, app_pid: TARGET.pid })) {
  const h = await setup({ helper: { 'ax.focused': focus } });
  const observeAt: number[] = [], actAt: number[] = [];
  const read = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer;
  h.helper['control.observe'] = (p) => { observeAt.push(h.clock); return read(p); };
  h.helper['control.act'] = () => { actAt.push(h.clock); return ok({ effect: 'unverifiable' }); };
  return { h, observeAt, actAt };
}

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
    const read = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer;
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

test('the user goes back to the bar while the target is read again: user_typing, nothing sent', async () => {
  const { h } = await timed();
  try {
    const id = await h.observe();
    barUntil(h, h.clock + 600);
    const read = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer;
    h.helper['control.observe'] = (p) => { h.hooks.onSleep = () => {}; h.state.panel = true; return read(p); };
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 'return' });
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['user_typing', false], JSON.stringify(r));
    assert.equal(h.sent('control.act').length, 0);
  } finally { h.cleanup(); }
});

test('computer use turned off while a typed act waits for the user\'s typing: nothing is sent, the refusal is the one for act off', async () => {
  const { h } = await timed();
  try {
    const id = await h.observe();
    h.host.event('input.activity', { kind: 'key', own: true });
    h.hooks.onSleep = () => { h.state.plugins = { read: true, act: false, images: true }; };
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'insert_text', text: 'bread' });
    assert.equal(h.sent('control.act').length, 0);
    const off = await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'insert_text', text: 'bread' });
    assert.deepEqual(r.error, off.error);
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['disabled', false]);
  } finally { h.cleanup(); }
});

test('an act whose checks outlast agentd\'s wait for it is not sent', async () => {
  const { h } = await timed();
  try {
    const id = await h.observe();
    h.host.event('input.activity', { kind: 'key', own: true });
    const read = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer;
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

test('secure input the helper does not know is asked once more; only a known false lets the shell read or act', async () => {
  const h = await setup();
  try {
    const entries = ['desktop_observe', 'desktop_act'] as const;
    const wrong: string[] = [];
    for (const { answers, known } of SECURE_READINGS) {
      for (const entry of entries) {
        h.helper['attention.sample'] = ok({ ts: 0, front: null, locked: false, secure_input: false });
        const id = await h.observe();
        const next = secureAnswers(answers);
        h.helper['attention.sample'] = () => ok({ ts: 0, front: null, locked: false, secure_input: next() });
        const op = entry === 'desktop_observe' ? 'control.observe' : 'control.act', before = h.sent(op).length;
        const r = await h.ask(entry, entry === 'desktop_observe' ? TARGET : { snapshot_id: id, ...PRESS });
        const left = h.sent(op).length > before;
        if (left !== known || (left ? r.error !== undefined : r.error?.code !== 'secure_input')) wrong.push(`${entry} ${JSON.stringify(answers)}`);
      }
    }
    assert.deepEqual(wrong, [], `${wrong.length} of ${SECURE_READINGS.length * entries.length} combinations`);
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

test('a key refused for its window, not its combination, keeps that reason', async () => {
  const h = await setup();
  try {
    for (const [code, said] of [['elevated_window', 'elevatedWindow'], ['own_shortcut', 'keyRefused'], ['action_refused', 'keyRefused']] as const) {
      h.helper['control.act'] = err(code);
      const r = await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'key', key: 'q', modifiers: ['cmd'] });
      assert.deepEqual([r.error?.code, r.error?.message], ['action_refused', i18n.t(`appMain:controlError.${said}`, { lng: 'zh-Hans' })], code);
    }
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

/** agentd's `agent_run` on /feed, of the run `run_id` in conversation c1. */
const agentRun = (phase: string, over: Record<string, unknown> = {}): StreamEvent =>
  ({ event: 'agent_run', id: null, data: JSON.stringify({ run_id: 'r1', conversation_id: 'c1', work_kind: 'foreground', phase, ...over }) });
/** agentd's `turn_accepted` on /feed: the user's line in conversation c1. */
const userLine = (over: Record<string, unknown> = {}): StreamEvent =>
  ({ event: 'turn_accepted', id: null, data: JSON.stringify({ line_id: 'l1', conversation_id: 'c1', source: 'text', trace_id: 't1', side: false, ...over }) });

/** A fixed-seed generator (mulberry32) in [0, 1): a seed plays the same sequence every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CUT_SEEDS = 20, CUT_STEPS = 30;

test(`any interleaving of acts with the user's input, a Stop, a cancel, a release or agentd going: the act at hand ends at once and is sent once, nothing goes on a look from before, a Stop refuses until a release or the user's line, a release ends the input watch (${CUT_SEEDS} seeds × ${CUT_STEPS} steps)`, async () => {
  const chat = { session_id: 'character:c1' };
  const CUTS = ['none', 'none', 'input', 'stop', 'cancel', 'release', 'agentd', 'settle-stop', 'settle-input', 'before-stop',
    'before-cancel'] as const;
  for (let seed = 1; seed <= CUT_SEEDS; seed += 1) {
    const random = seeded(seed), pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
    const steps: string[] = [];
    const check = (ok: unknown, message: string) => assert.ok(ok, `seed ${seed}: ${message}\n${steps.join('\n')}`);
    const h = await setup();
    // control.act answers once let go, or as soon as its request is interrupted.
    const gate = { letGo: (): void => {} };
    h.helper['control.act'] = (_p, signal) => new Promise<FakeAnswer>((resolve) => {
      gate.letGo = () => resolve(ok({ effect: 'unverifiable' }));
      signal?.addEventListener('abort', () => resolve(err('cancelled')), { once: true });
    });
    // known: the session read or acted since it was last released; fresh: a look since the last act or interruption.
    let stopped = false, known = false, inputSince = false, fresh: string | null = null;
    const stale: string[] = [];
    const cut = () => {
      if (fresh) stale.push(fresh);
      fresh = null;
    };
    const watchEnded = () => {
      const watch = h.sent('input.watch');
      check(watch.length === 0 || watch.at(-1)![1].enabled === false, `the input watch is still on: ${JSON.stringify(watch)}`);
    };
    const look = async () => {
      const reads = h.sent('control.observe').length, r = await h.ask('desktop_observe', TARGET, chat);
      if (stopped) {
        check(r.error?.code === 'stopped' && h.sent('control.observe').length === reads, `a stopped session read: ${JSON.stringify(r)}`);
        return;
      }
      check(r.result, `a look nothing stopped: ${JSON.stringify(r)}`);
      fresh = r.result!.snapshot_id as string;
      known = true;
    };
    const interrupt = async (kind: string) => {
      if (kind === 'input' || kind === 'settle-input') h.host.event('input.activity', { kind: 'click' });
      else if (kind === 'stop' || kind === 'settle-stop' || kind === 'before-stop') {
        void h.host.stopControl();
        stopped = known;
      } else if (kind === 'cancel' || kind === 'before-cancel') void h.ask('desktop_cancel', {}, chat);
      else if (kind === 'release') {
        void h.ask('desktop_release', {}, chat);
        stopped = known = false;
      } else if (kind === 'agentd') {
        h.host.agentd(false);
        h.host.agentd(true);
        stopped = known = false;
      }
    };
    try {
      for (let step = 0; step < CUT_STEPS; step += 1) {
        const op = pick(['act', 'act', 'act', 'look', 'look-stop', 'stale', 'input', 'stop', 'cancel', 'release', 'agentd', 'line'] as const);
        if (op === 'act') {
          if (!fresh) await look();
          await h.advance(1000);
          const sent = h.sent('control.act').length;
          if (stopped) {
            const r = await h.ask('desktop_act', { snapshot_id: fresh ?? stale.at(-1) ?? 'o-t-0', ...PRESS }, chat);
            steps.push('act on a stopped session');
            check(r.error?.code === 'stopped' && h.sent('control.act').length === sent, `a stopped session acted: ${JSON.stringify(r)}`);
            continue;
          }
          const kind = pick(CUTS);
          steps.push(`act cut by ${kind}`);
          let reads = Infinity; // control.observe sent when a cut came before the act went or while the window settled
          if (kind.startsWith('before-')) {
            // the collaboration bar holds the focus: the act waits for it before it goes, and the cut comes in that wait
            h.state.panel = true;
            h.hooks.onSleep = () => {
              h.hooks.onSleep = () => {};
              h.state.panel = false;
              reads = h.sent('control.observe').length;
              void interrupt(kind);
            };
          }
          let answered = false;
          const acting = h.ask('desktop_act', { snapshot_id: fresh, ...PRESS }, chat).then((r) => { answered = true; return r; });
          for (let i = 0; i < 200 && !answered && h.sent('control.act').length === sent; i += 1) await new Promise((r) => setTimeout(r, 1));
          if (reads !== Infinity) {
            if (h.sent('control.act').length !== sent) gate.letGo();
            const r = await acting;
            check(h.sent('control.act').length === sent, `an act cut by ${kind} before it went was sent`);
            check(r.error?.code === 'stopped' && !r.result && h.sent('control.observe').length === reads,
              `an act cut by ${kind} before it went: ${JSON.stringify(r)}, read ${h.sent('control.observe').length - reads} times after`);
            inputSince = false;
            cut();
            await h.advance(0);
            continue;
          }
          h.state.panel = false;
          h.hooks.onSleep = () => {};
          if (h.sent('control.act').length === sent) {
            const r = await acting;
            // the user's input between two acts pauses the next once; the look, read after it, still holds
            check(r.error?.code === 'user_paused' && inputSince, `an act nothing stopped was not sent: ${JSON.stringify(r)}`);
            inputSince = false;
            continue;
          }
          inputSince = false;
          if (kind.startsWith('settle-')) {
            h.hooks.onSleep = () => {
              h.hooks.onSleep = () => {};
              reads = h.sent('control.observe').length;
              void interrupt(kind);
            };
          }
          if (kind === 'none' || kind.startsWith('settle-')) gate.letGo();
          else await interrupt(kind);
          // The helper's control.act answers only when let go or interrupted: an act the cut did not reach never ends.
          let timer: NodeJS.Timeout | undefined;
          const ended = await Promise.race([acting, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 500); })]);
          clearTimeout(timer);
          if (ended === null) gate.letGo();
          check(ended !== null, `an act cut by ${kind} did not end`);
          const r = ended!;
          h.hooks.onSleep = () => {};
          check(h.sent('control.act').length === sent + 1, `the act went ${h.sent('control.act').length - sent} times`);
          if (kind.startsWith('settle-')) check(h.sent('control.observe').length <= reads, 'the window was read after the cut');
          if (kind === 'none') check(r.result?.effect, `an act nothing cut: ${JSON.stringify(r)}`);
          else if (kind === 'settle-input') {
            // it ran: the user's input only cut its wait short, and it gives no look to act on
            check(typeof r.result?.action_id === 'string' && isDeepStrictEqual(r.result, { action_id: r.result.action_id,
              effect: 'unverifiable', verified: false, user_acted: true,
              target: { bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, process_generation: 1000, bounds: WINDOWS[0].bounds } }),
              `an act whose wait the user cut: ${JSON.stringify(r)}`);
          } else check(r.error?.code === (kind === 'input' ? 'user_paused' : 'stopped'), `an act cut by ${kind}: ${JSON.stringify(r)}`);
          cut();
          await h.advance(0);
          if (kind === 'release' || kind === 'agentd') watchEnded();
        } else if (op === 'look') {
          steps.push('look');
          await look();
        } else if (op === 'look-stop') {
          steps.push('a Stop while a look is out');
          if (stopped) {
            await look();
            continue;
          }
          // control.observe answers only when let go or interrupted
          const observe = h.helper['control.observe'], letGo = { look: (): void => {} };
          h.helper['control.observe'] = (p, signal) => new Promise<FakeAnswer>((resolve) => {
            letGo.look = () => resolve(typeof observe === 'function' ? observe(p) : observe);
            signal?.addEventListener('abort', () => resolve(err('cancelled')), { once: true });
          });
          const reads = h.sent('control.observe').length, acts = h.sent('control.act').length;
          let answered = false;
          const looking = h.ask('desktop_observe', TARGET, chat).then((r) => { answered = true; return r; });
          for (let i = 0; i < 200 && !answered && h.sent('control.observe').length === reads; i += 1) await new Promise((r) => setTimeout(r, 1));
          check(!answered && h.sent('control.observe').length === reads + 1, 'a look did not go out');
          void h.host.stopControl();
          stopped = known = true;
          let timer: NodeJS.Timeout | undefined;
          const ended = await Promise.race([looking, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 500); })]);
          clearTimeout(timer);
          if (ended === null) letGo.look();
          const r = ended ?? await looking;
          h.helper['control.observe'] = observe;
          check(ended !== null, 'a look a Stop cut did not end');
          check(r.error?.code === 'stopped' && !r.result && h.sent('control.act').length === acts, `a look a Stop cut: ${JSON.stringify(r)}`);
          cut();
          await h.advance(0);
        } else if (op === 'stale' && stale.length > 0) {
          steps.push('act on a look from before');
          const sent = h.sent('control.act').length;
          await h.advance(1000);
          let answered = false;
          const acting = h.ask('desktop_act', { snapshot_id: pick(stale), ...PRESS }, chat).then((r) => { answered = true; return r; });
          for (let i = 0; i < 200 && !answered && h.sent('control.act').length === sent; i += 1) await new Promise((r) => setTimeout(r, 1));
          gate.letGo(); // one that went out anyway answers, to fail below
          const r = await acting;
          check(r.error && h.sent('control.act').length === sent, `an act on a look from before an act or a cut: ${JSON.stringify(r)}`);
          known = true; // a refused act is still at work: a Stop ends it too
        } else if (op === 'line') {
          steps.push('the user\'s line');
          h.host.feed(userLine());
          stopped = false;
        } else if (op !== 'stale') {
          steps.push(op);
          if (op === 'release') await h.ask('desktop_release', {}, chat);
          else if (op === 'cancel') await h.ask('desktop_cancel', {}, chat);
          else await interrupt(op);
          inputSince = inputSince || op === 'input';
          cut();
          await h.advance(0);
          if (op === 'release' || op === 'agentd') {
            stopped = known = false;
            watchEnded();
          }
        }
      }
      steps.push('released, then a look and an act');
      await h.ask('desktop_release', {}, chat);
      stopped = known = false;
      await look();
      await h.advance(1000);
      const sent = h.sent('control.act').length, acting = h.ask('desktop_act', { snapshot_id: fresh, ...PRESS }, chat);
      for (let i = 0; i < 200 && h.sent('control.act').length === sent; i += 1) await new Promise((r) => setTimeout(r, 1));
      gate.letGo();
      check((await acting).result?.effect, 'the session acts again after its release');
    } finally { h.cleanup(); }
  }
});

test('computer use stays active from a task\'s first act until the task ends, and Stop between two acts refuses the next', async () => {
  const h = await setup(), chat = { session_id: 'character:c1' };
  const act = async (extra = chat) => h.ask('desktop_act', { snapshot_id: await h.observe(TARGET, extra), ...PRESS }, extra);
  const active = async () => {
    await h.advance(0);
    return h.host.computerUse.active;
  };
  try {
    h.host.feed(agentRun('running'));
    await h.observe(TARGET, chat);
    assert.equal(await active(), false, 'a look alone holds nothing');
    assert.ok((await act()).result);
    await h.advance(60_000);
    assert.ok((await act()).result);
    const acting = h.states.slice(h.phases.indexOf('executing')) as { active: boolean }[];
    assert.ok(acting.length > 4 && acting.every((s) => s.active), JSON.stringify(acting));
    assert.equal(h.host.state.active, true);

    // Only the end of the turn that acts is the task's end.
    for (const other of [{ run_id: 'job', work_kind: 'background' }, { run_id: 'r2', conversation_id: 'c2' }]) h.host.feed(agentRun('completed', other));
    h.host.feed({ event: 'gap', id: null, data: '{}' });
    h.host.feed(agentRun('running', { run_id: 'side' }));
    h.host.feed(agentRun('completed', { run_id: 'side' }));
    assert.equal(await active(), true);

    const sent = h.sent('control.act').length, next = await h.observe(TARGET, chat);
    void h.host.stopControl();
    assert.equal(await active(), false);
    assert.equal((await h.ask('desktop_act', { snapshot_id: next, ...PRESS }, chat)).error?.code, 'stopped');
    assert.equal((await h.ask('desktop_observe', TARGET, chat)).error?.code, 'stopped');
    assert.deepEqual([h.sent('control.act').length, await active()], [sent, false]);
    // No end of the stopped run reaches the feed: the user's next line lifts the Stop, not agentd's release minutes later.
    for (const line of [userLine({ side: true }), userLine({ conversation_id: 'c2' })]) h.host.feed(line);
    assert.equal((await h.ask('desktop_observe', TARGET, chat)).error?.code, 'stopped', 'a side line and another conversation\'s do not');
    h.host.feed(userLine());
    await h.advance(0);
    assert.ok((await act()).result, 'the user asked again');

    const own = { session_id: 'own-1' };
    for (const [name, over, session] of [
      ['the turn completes', () => h.host.feed(agentRun('completed')), chat],
      ['the turn waits for the user\'s answer', () => h.host.feed(agentRun('waiting_user')), chat],
      ['agentd releases the session', () => h.ask('desktop_release', {}, own), own],
      ['the task is cancelled', () => h.ask('desktop_cancel', {}, own), own],
      ['the helper goes', () => { h.host.helper(false); h.host.helper(true); }, own],
      ['agentd goes', () => h.host.agentd(false), own],
    ] as const) {
      assert.ok((await act(session)).result, name);
      assert.equal(await active(), true, name);
      await over();
      assert.equal(await active(), false, name);
      assert.equal((h.states.at(-1) as { active: boolean }).active, false, name);
    }
  } finally { h.cleanup(); }
});

for (const [platform, appId] of [['mac', 'com.example.Form'], ['Windows', 'form.exe']] as const) {
  test(`${platform}: two windows with the same app and title: she acts in one only on a read naming it, once the user spoke after she was told`, async () => {
    const form = (pid: number, window_id: number, title = 'Form', app_id: string = appId) =>
      ({ window_id, pid, bounds: { x: pid, y: 0, width: 800, height: 600 }, layer: 0, title, app_name: 'Form', app_id });
    const h = await setup(), chat = { session_id: 'character:c1' };
    // pid 4 is another app whose window has the same title.
    const twin = form(2, 22);
    let windows = [form(1, 11), form(3, 33, 'Another'), form(4, 44, 'Form', 'other.app')];
    h.helper['apps.running'] = (p) => ok({ apps: [1, 2, 3, 4].filter((pid) => p.pid === undefined || pid === p.pid)
      .map((pid) => ({ pid, name: pid === 4 ? 'Other' : 'Form', app_id: pid === 4 ? 'other.app' : appId, launched_at: 1000, regular: true })) });
    h.helper['windows.list'] = (p) => ok({ windows: windows.filter((w) => p.pid === undefined || w.pid === p.pid) });
    const act = async (target: Record<string, unknown>, ask: Record<string, unknown> = PRESS, extra = chat) =>
      h.ask('desktop_act', { snapshot_id: await h.observe(target, extra), ...ask }, extra);
    const refused = async (what: string, target: Record<string, unknown>, ask?: Record<string, unknown>, extra = chat) => {
      const sent = h.sent('control.act').length, error = (await act(target, ask, extra)).error;
      assert.deepEqual([error?.code, error?.dispatched, h.sent('control.act').length], ['target_ambiguous', false, sent], what);
      return error!;
    };
    try {
      h.host.feed(agentRun('running'));
      assert.ok((await act({ pid: 1 })).result, 'another app\'s window with the same title is no lookalike');
      windows = [...windows, twin];
      assert.ok((await act({ pid: 1 })).result, 'her task goes on in the window it acts in');

      h.host.feed(agentRun('completed'));
      await h.advance(0);
      assert.equal((await h.ask('desktop_observe', { pid: 1 }, chat)).error?.code, 'target_ambiguous', 'a pid does not say which');
      assert.equal(((await h.ask('desktop_status', { target: { pid: 1 } }, chat)).result?.windows as unknown[]).length, 2);
      const told = await refused('desktop_status first does not answer', { pid: 1, window_id: 11 });
      assert.match(told.message, /window_id 22/);
      assert.equal(h.host.state.action, i18n.t('appMain:control.sameWindows'));
      assert.doesNotMatch(h.host.state.action, /window_id|_id/, 'the card names no field');
      await refused('the same act again', { pid: 1, window_id: 11 });
      await refused('the other window', { pid: 2, window_id: 22 });
      for (const ask of [{ action: 'type', element_id: 'e1', text: 'x' }, { action: 'key', key: 'return' },
        { action: 'scroll', x: 5, y: 5, delta_y: 3 }, { action: 'drag', x: 5, y: 5, to_x: 50, to_y: 50 }]) await refused(ask.action, { pid: 1, window_id: 11 }, ask);
      h.host.feed(userLine({ side: true }));
      await refused('a side line', { pid: 1, window_id: 11 });
      const own = { session_id: 'own-1' };
      await refused('a session with no lines on the feed', { pid: 1, window_id: 11 }, PRESS, own);

      h.host.feed(userLine());
      windows = windows.filter((w) => w !== twin);
      const unnamed = await h.observe({ pid: 1 }, chat);
      windows = [...windows, twin];
      const error = (await h.ask('desktop_act', { snapshot_id: unnamed, ...PRESS }, chat)).error;
      assert.deepEqual([error?.code, error?.dispatched], ['target_ambiguous', false], 'a read that named no window_id');
      assert.ok((await act({ pid: 2, window_id: 22 }, { action: 'drag', x: 5, y: 5, to_x: 50, to_y: 50 })).result, 'the user spoke since');
      assert.ok((await act({ pid: 1, window_id: 11 }, { action: 'key', key: 'return' })).result);
      await refused('own sessions stay refused', { pid: 1, window_id: 11 }, PRESS, own);

      const c2 = { session_id: 'character:c2' };
      await h.ask('desktop_status', { target: { pid: 1 } }, c2);
      h.host.feed(userLine({ conversation_id: 'c2', line_id: 'l2' }));
      assert.ok((await act({ pid: 1, window_id: 11 }, PRESS, c2)).result, 'desktop_status told her, and the user spoke since');

      const status = await h.ask('desktop_status', { target: { pid: 1 } }, { session_id: 's2' });
      const { bounds } = form(1, 11);
      assert.deepEqual(status.result?.windows, [{ window_id: 11, pid: 1, bundle_id: appId, bounds, same_title: true },
        { window_id: 22, pid: 2, bundle_id: appId, bounds: twin.bounds, same_title: true }]);
      assert.deepEqual((await h.ask('desktop_status', { target: { pid: 3 } })).result?.windows,
        [{ window_id: 33, pid: 3, bundle_id: appId, bounds: form(3, 33).bounds }]);
    } finally { h.cleanup(); }
  });
}

test('a window without an app id is told apart from its process\'s same-titled windows, and one missing from the window list is not taken as alone', async () => {
  const form = (window_id: number, title: string, app_id?: string) =>
    ({ window_id, pid: 1, bounds: { x: window_id, y: 0, width: 800, height: 600 }, layer: 0, title, app_name: 'Form', ...(app_id !== undefined && { app_id }) });
  const h = await setup();
  let windows = [form(11, 'Form')], unlisted: number[] = [], n = 0;
  h.helper['apps.running'] = (p) => ok({ apps: [{ pid: 1, name: 'Form', app_id: 'com.example.Form', launched_at: 1000, regular: true }]
    .filter((a) => p.pid === undefined || a.pid === p.pid) });
  h.helper['windows.list'] = (p) => ok({ windows: windows.filter((w) => (p.pid === undefined ? !unlisted.includes(w.window_id) : w.pid === p.pid)) });
  const act = async (target: Record<string, unknown> = { pid: 1, window_id: 11 }) => {
    const chat = { session_id: `character:c${n++}` };
    return h.ask('desktop_act', { snapshot_id: await h.observe(target, chat), ...PRESS }, chat);
  };
  try {
    assert.ok((await act()).result, 'one window');
    windows = [form(11, 'Form'), form(12, 'Other')];
    assert.ok((await act()).result, 'another title');
    windows = [form(11, 'Form'), form(12, 'Form')];
    assert.equal((await act()).error?.code, 'target_ambiguous', 'neither has an app id');
    windows = [form(11, 'Form', 'com.example.Form'), form(12, 'Form')];
    assert.equal((await act()).error?.code, 'target_ambiguous', 'the other has no app id');
    windows = [{ ...form(11, 'Z'), pid: 2 }, form(11, 'Form', 'com.example.Form'), form(12, 'Form', 'com.example.Form')];
    assert.equal((await act()).error?.code, 'target_ambiguous', 'listed twice, under two processes');
    windows = [form(11, 'Form')];
    unlisted = [11];
    assert.equal((await act()).error?.code, 'target_ambiguous', 'missing from the list of all windows');
    assert.equal((await h.ask('desktop_observe', { pid: 1 }, { session_id: 'character:c-unnamed' })).error?.code, 'target_ambiguous');
  } finally { h.cleanup(); }
});

test('the user\'s answer about two same windows counts after agentd released the session in between, once, and not after agentd restarts', async () => {
  const appId = 'com.example.Form';
  const form = (pid: number, window_id: number, title: string) =>
    ({ window_id, pid, bounds: { x: pid, y: 0, width: 800, height: 600 }, layer: 0, title, app_name: 'Form', app_id: appId });
  const h = await setup(), chat = { session_id: 'character:c1' };
  const windows = [form(1, 11, 'Form'), form(2, 22, 'Form'), form(5, 55, 'Draft'), form(6, 66, 'Draft')];
  h.helper['apps.running'] = (p) => ok({ apps: [1, 2, 5, 6].filter((pid) => p.pid === undefined || pid === p.pid)
    .map((pid) => ({ pid, name: 'Form', app_id: appId, launched_at: 1000, regular: true })) });
  h.helper['windows.list'] = (p) => ok({ windows: windows.filter((w) => p.pid === undefined || w.pid === p.pid) });
  const act = async (target: Record<string, unknown>) => h.ask('desktop_act', { snapshot_id: await h.observe(target, chat), ...PRESS }, chat);
  const refused = async (what: string, target: Record<string, unknown>) =>
    assert.equal((await act(target)).error?.code, 'target_ambiguous', what);
  const turnEnds = async () => {
    h.host.feed(agentRun('completed'));
    assert.deepEqual((await h.ask('desktop_release', {}, chat)).result, { released: true });
  };
  try {
    await refused('not answered yet', { pid: 1, window_id: 11 });
    await turnEnds();
    h.host.feed(userLine());
    assert.ok((await act({ pid: 1, window_id: 11 })).result, 'the user answered after the release');
    await refused('another pair the user was never asked about', { pid: 5, window_id: 55 });

    await turnEnds();
    h.host.feed(userLine({ line_id: 'l2' }));
    assert.ok((await act({ pid: 5, window_id: 55 })).result, 'the pair she was told of before the release');
    await refused('an answer used before a release does not carry past it', { pid: 1, window_id: 11 });

    // An answer she never acted on ends with its turn too: later lines about other things do not renew it.
    h.host.feed(userLine({ line_id: 'l2b' }));
    await h.ask('desktop_release', {}, chat);
    h.host.feed(userLine({ line_id: 'l2c' }));
    await refused('an answer not used in its turn does not wait for a later one', { pid: 1, window_id: 11 });

    h.host.agentd(false);
    h.host.agentd(true);
    h.host.feed(userLine({ line_id: 'l3' }));
    await refused('a new agentd starts with nothing told', { pid: 1, window_id: 11 });

    // desktop_status alone never refused her: what it told does not wait past the release for the user's next line.
    await h.ask('desktop_status', { target: { pid: 5 } }, chat);
    await turnEnds();
    h.host.feed(userLine({ line_id: 'l4' }));
    await refused('desktop_status before a release', { pid: 5, window_id: 55 });
  } finally { h.cleanup(); }
});

/** Windows 11 and 22 of the app com.example.Form, each in its own process (pid 1, 2), with the same title; the helper
 *  gives titles only when asked for them. `names`: the apps' shown names by pid. */
async function sameWindows(o: Parameters<typeof setup>[0] = {}, names: Record<number, string> = {}) {
  const form = (pid: number, window_id: number, app_id = 'com.example.Form') =>
    ({ window_id, pid, bounds: { x: pid, y: 0, width: 800, height: 600 }, layer: 0, title: 'Form', app_name: names[pid] ?? 'Form', app_id });
  const h = await setup(o);
  const all = { windows: [form(1, 11), form(2, 22), form(4, 44, 'other.app')] };
  h.helper['apps.running'] = (p) => ok({ apps: all.windows.filter((w) => p.pid === undefined || w.pid === p.pid)
    .map((w) => ({ pid: w.pid, name: names[w.pid] ?? 'Form', app_id: w.app_id, launched_at: 1000, regular: true })) });
  h.helper['windows.list'] = (p) => ok({ windows: all.windows.filter((w) => p.pid === undefined || w.pid === p.pid)
    .map((w) => (p.include_titles === true ? w : { ...w, title: undefined, app_name: undefined })) });
  return { h, all, form };
}

test('an act refused before it went out does not make its window one her task acts in', async () => {
  const { h, all, form } = await sameWindows(), chat = { session_id: 'character:c1' };
  const twin = all.windows.splice(1, 1)[0];
  try {
    h.host.feed(agentRun('running'));
    const id = await h.observe({ pid: 1, window_id: 11 }, chat);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'press', element_id: 'e7' }, chat)).error?.code, 'element_required');
    all.windows.push(twin);
    assert.equal((await h.ask('desktop_observe', { pid: 1 }, chat)).error?.code, 'target_ambiguous', 'a read that names no window');
    const named = await h.observe({ pid: 1, window_id: 11 }, chat);
    const error = (await h.ask('desktop_act', { snapshot_id: named, ...PRESS }, chat)).error;
    assert.deepEqual([error?.code, error?.dispatched, h.sent('control.act').length], ['target_ambiguous', false, 0]);
    all.windows = all.windows.filter((w) => w !== twin);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe({ pid: 1, window_id: 11 }, chat), ...PRESS }, chat)).result);
    all.windows.push(form(2, 22));
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe({ pid: 1, window_id: 11 }, chat), ...PRESS }, chat)).result,
      'an act that went out keeps her task in its window');
  } finally { h.cleanup(); }
});

test('a read taken before the user answered which of two same windows does not act on that answer; one taken after does', async () => {
  const { h } = await sameWindows(), chat = { session_id: 'character:c1' };
  try {
    await h.ask('desktop_status', { target: { pid: 1 } }, chat);
    const early = await h.observe({ pid: 1, window_id: 11 }, chat);
    h.host.feed(userLine());
    const error = (await h.ask('desktop_act', { snapshot_id: early, ...PRESS }, chat)).error;
    assert.deepEqual([error?.code, error?.dispatched, h.sent('control.act').length], ['target_ambiguous', false, 0]);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe({ pid: 1, window_id: 11 }, chat), ...PRESS }, chat)).result);
  } finally { h.cleanup(); }
});

test('desktop_status names another process\'s same window only when the rules let that process be read, and reads no other app\'s titles', async () => {
  const { h, form } = await sameWindows({ blacklist: parseBlacklist({ mode: 'deny', app_names: ['Secret Form'] }) }, { 2: 'Secret Form' });
  const chat = { session_id: 'character:c1' };
  const own = (w: ReturnType<typeof form>) => ({ window_id: w.window_id, pid: w.pid, bundle_id: w.app_id, bounds: w.bounds, same_title: true });
  try {
    assert.deepEqual((await h.ask('desktop_status', { target: { pid: 1 } }, chat)).result?.windows, [own(form(1, 11))]);
    assert.equal((await h.ask('desktop_observe', { pid: 1 }, chat)).error?.code, 'target_ambiguous', 'the hidden window still looks the same');
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe({ pid: 1, window_id: 11 }, chat), ...PRESS }, chat)).error?.code,
      'target_ambiguous');
    h.state.blacklist = NO_RULES;
    assert.deepEqual((await h.ask('desktop_status', { target: { pid: 1 } }, chat)).result?.windows, [own(form(1, 11)), own(form(2, 22))]);
    const titled = h.sent('windows.list').filter(([, p]) => p.include_titles === true);
    assert.ok(titled.length > 0 && titled.every(([, p]) => p.pid === 1 || p.pid === 2), JSON.stringify(titled));
  } finally { h.cleanup(); }
});

test('an app is found by its id, file name or name in any case and answered with its own id; one excluded by its file name is refused', async () => {
  const notepad = { pid: 960, name: '记事本', app_id: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', launched_at: 5000, regular: true,
    path: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad\\Notepad\\Notepad.exe' };
  const h = await setup({ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.Notes'] }) });
  h.helper['apps.running'] = (p) => ok({ apps: [...APPS.map((a) => ({ ...a, regular: true })), notepad,
    { pid: 950, name: 'Background', app_id: 'background.exe', launched_at: 1, regular: false }].filter((a) => p.pid === undefined || a.pid === p.pid) });
  h.helper['windows.list'] = (p) => ok({ windows: [...WINDOWS, { window_id: 96, pid: 960, bounds: WINDOWS[0].bounds, layer: 0, title: 'a.txt' }]
    .filter((w) => p.pid === undefined || w.pid === p.pid) });
  const observed = async (bundle_id: string) => {
    const r = (await h.ask('desktop_observe', { target: { bundle_id } })).result;
    return [(r?.target as { bundle_id: string } | undefined)?.bundle_id, r?.app_names];
  };
  try {
    // agentd matches the name it asked for against the app's id and app_names.
    for (const bundle_id of ['com.apple.TextEdit', 'COM.apple.textedit', 'textEDIT']) assert.deepEqual(await observed(bundle_id), ['com.apple.TextEdit', ['TextEdit']]);
    for (const bundle_id of ['notepad.exe', '记事本']) assert.deepEqual(await observed(bundle_id), [notepad.app_id, ['Notepad.exe', '记事本']]);
    h.state.blacklist = parseBlacklist({ mode: 'deny', bundle_ids: ['notepad.exe'] });
    for (const [method, target] of [['desktop_observe', { bundle_id: 'notepad.exe' }], ['desktop_observe', { pid: 960 }], ['desktop_status', { bundle_id: 'notepad.exe' }]] as const) {
      assert.equal((await h.ask(method, { target })).error?.code, 'blacklisted', `${method} ${JSON.stringify(target)}`);
    }
    for (const method of ['desktop_status', 'desktop_observe']) {
      assert.deepEqual((await h.ask(method, { target: { bundle_id: 'Pages.exe' } })).error,
        { code: 'target_ambiguous', message: '没有找到正在运行的「Pages.exe」', retryable: false });
    }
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
  const h = await setup({ plugins: { read: true, act: false, images: true } });
  try {
    await h.observe({ ...TARGET, watch_input: true }, { session_id: 'guide' });
    const id = await h.observe();
    assert.deepEqual((await h.ask('desktop_release', {}, { session_id: 'guide' })).result, { released: true });
    assert.deepEqual(h.sent('input.watch').map(([, p]) => p), [{ enabled: true }, { enabled: false }]);
    h.state.plugins = { read: true, act: true, images: true };
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.deepEqual(h.sent('control.act'), []);
  } finally { h.cleanup(); }
});

test('an acting session holds the input monitor: another watcher stopping (the character hidden) leaves it on, as desktop_status says', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-helper-'));
  writeFileSync(join(dir, 'helper.cjs'), WATCHING_HELPER);
  const supervisor = new HelperSupervisor({ executable: process.execPath, prefix: [join(dir, 'helper.cjs')], supportDir: dir, clientVersion: 'test' });
  const watching = async () => {
    // An op of the fake helper's own, outside ops.json.
    const r: FakeAnswer = await supervisor.request('watching' as HelperOp);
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
      const id = await h.observe(), listed = h.helper['windows.list'] as (p: Record<string, unknown>) => FakeAnswer;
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
    enabled: () => ({ read: true, act: true, images: true }),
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
