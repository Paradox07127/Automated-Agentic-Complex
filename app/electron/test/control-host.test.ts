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
import type { FakeAnswer } from './fake-helper.ts';
import type { StreamEvent } from '../src/common/page.ts';
import { controlEndpoint } from '../src/common/agentd.ts';
import { type ControlTarget, controlTokenPath } from '../src/common/computer-control.ts';
import { ControlHost } from '../src/main/control/host.ts';
import { shellPlatform } from '../src/main/platform/index.ts';
import { settle, until } from './wait.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });
type Answer = FakeAnswer | ((params: Record<string, unknown>, signal?: AbortSignal) => FakeAnswer | Promise<FakeAnswer>);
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

async function setup(o: { helper?: Record<string, Answer>; plugins?: { read: boolean; act: boolean; images: boolean }; blacklist?: BlacklistRules;
  sharedCrop?: (target: ControlTarget) => Promise<string | null> } = {}) {
  const support = mkdtempSync(join(tmpdir(), 'cc-'));
  const endpoint = controlEndpoint(support, 'mac', process.getuid?.() ?? 0);
  let clock = 1_763_539_200_000;
  const state = { plugins: o.plugins ?? { read: true, act: true, images: true }, blacklist: o.blacklist ?? NO_RULES, panel: false };
  const requests: [string, Record<string, unknown>][] = [];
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
        { element_id: 'e0', role: 'AXWindow', enabled: true, actions: [] },
        { element_id: 'e1', role: 'AXTextField', enabled: true, actions: ['AXPress'],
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
      request: async (op, params = {}, signal) => {
        requests.push([op, params]);
        const a = helper[op];
        if (a === undefined) return err('unsupported');
        return typeof a === 'function' ? a(params, signal) : a;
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
    log: () => {}, onState: () => {}, sharedCrop: o.sharedCrop,
  });
  host.helper(true);
  await settle(40);

  /** agentd's client (tool_gateway/computer_use.py) through the helper: one JSON request on a new connection, one answer back.
   *  An observe names its window by `target`, here given beside the flags. */
  const ask = (method: string, given: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<Reply> =>
    new Promise((resolve) => {
      const { pid, window_id, bundle_id, ...flags } = given;
      const params = method === 'desktop_observe' ? { target: { pid, window_id, bundle_id }, ...flags } : given;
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
  return { host, ask, advance, observe, sent, requests, state, endpoint, helper, cleanup, sleeps, hooks,
    get clock() { return clock; } };
}

test('desktop_status lists no blacklisted app and no window whose title is refused', async () => {
  const h = await setup({ blacklist: parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.Notes'], title_patterns: ['^notes\\.txt$'] }) });
  try {
    assert.equal((await h.ask('desktop_status', { target: { bundle_id: 'com.apple.Notes' } })).error?.code, 'blacklisted');
    assert.equal((await h.ask('desktop_status', { target: { pid: 900 } })).error?.code, 'browser_driver_required');
    assert.deepEqual((await h.ask('desktop_status', { target: TARGET })).result?.windows, []);
  } finally { h.cleanup(); }
});

test('with computer use on an act goes through and what a look and a check read comes back redacted', async () => {
  const h = await setup({ helper: { 'control.read': ok({ value: 'write to a@b.com', title: 'To' }) } });
  try {
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true });
    assert.equal(r.result?.tree, 'e0 window notes.txt\n\te1 text field To = write to [已遮蔽:邮箱]');
    assert.equal(r.result?.selected_text, '[已遮蔽:邮箱]');
    const read = await h.ask('desktop_verify', { snapshot_id: r.result?.snapshot_id, element_id: 'e1', expected_value: 'write to a@b.com' });
    assert.deepEqual([read.result?.effect, JSON.stringify(read).includes('a@b.com')], ['confirmed', false]);
    const act = await h.ask('desktop_act', { snapshot_id: r.result?.snapshot_id, action: 'set_value', element_id: 'e1', text: 'hi' });
    assert.deepEqual([act.result?.effect, h.sent('control.act').length], ['confirmed', 1]);
  } finally { h.cleanup(); }
});

test('only 屏幕识读 on: windows are read, no act goes out; with neither on nothing is read', async () => {
  const h = await setup({ plugins: { read: true, act: false, images: true } });
  try {
    const id = await h.observe();
    const act = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.deepEqual([act.error?.code, act.error?.dispatched], ['disabled', false]);
    h.state.plugins = { read: false, act: false, images: true };
    const reads = h.requests.filter(([op]) => op !== 'control.respond').length;
    for (const [method, params] of [['desktop_observe', TARGET], ['desktop_act', { snapshot_id: id, ...PRESS }],
      ['desktop_verify', { snapshot_id: id, element_id: 'e1' }]] as const) {
      assert.equal((await h.ask(method, params)).error?.code, 'disabled', method);
    }
    assert.equal(h.requests.filter(([op]) => op !== 'control.respond').length, reads);
    assert.deepEqual(h.sent('control.act'), []);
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
    h.state.plugins = { ...off, images: true };
    const observe = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer;
    h.helper['control.observe'] = (p) => { h.state.plugins = off; return observe(p); };
    const raced = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.deepEqual([raced.result?.image, raced.result?.image_withheld], [undefined, 'screenshots_off']);
  } finally { h.cleanup(); }
});

test('images from an incomplete or sensitive control read cannot reach the model, which still gets the controls', async () => {
  const h = await setup();
  const walk = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer & { ok: true };
  try {
    for (const sensitive of [true, undefined]) {
      h.helper['control.observe'] = (p) => ok({ ...walk(p).result, image_sensitive: sensitive,
        image: { format: 'png', data: 'synthetic-private-pixels' } });
      const result = await h.ask('desktop_observe', { ...TARGET, include_image: true });
      assert.deepEqual([result.result?.image, result.result?.image_withheld, (result.result?.elements as unknown[]).length], [undefined, 'secure_input', 2]);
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
  const walk = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer & { ok: true };
  try {
    assert.equal((await h.ask('desktop_observe', TARGET)).result?.image, undefined);
    assert.deepEqual(shared.asked, []);
    const r = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.deepEqual([r.result?.image, r.result?.image_withheld], [{ mime_type: 'image/png', data: 'shared-crop-pixels' }, undefined]);
    // A crop at any other frame or window would hand the model pixels of whatever else is on screen there.
    const frame = { bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, launchedAt: 1000, frame: WINDOWS[0].bounds };
    assert.ok(shared.asked.length > 0 && shared.asked.every((target) => isDeepStrictEqual(target, frame)), JSON.stringify(shared.asked));
    for (const sensitive of [true, undefined]) {
      h.helper['control.observe'] = (p) => ok({ ...walk(p).result, image_sensitive: sensitive });
      const refused = await h.ask('desktop_observe', { ...TARGET, include_image: true });
      assert.equal(refused.result?.image_withheld, 'secure_input');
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
      h.helper['control.observe'] = (p) => { live = false; return walk(p); };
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
      h.helper['control.observe'] = (p) => {
        h.helper['windows.list'] = (q) => { live = false; return list(q); };
        return walk(p);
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
      assert.equal(refused.result?.image_withheld, 'secure_input', String(second));
      assert.ok(!JSON.stringify(refused).includes('-pixels'));
    }
    sensitive = [false, false];
    assert.deepEqual((await look()).result?.image, { mime_type: 'image/png', data: 'after-walk-pixels' });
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

test('a system dialog is not a target: only layer-0 windows are asked for, and a window outside them is refused', async () => {
  const h = await setup();
  try {
    // A permission or login dialog is not a layer-0 window: the helper's layer-0 list leaves it out.
    assert.equal((await h.ask('desktop_observe', { pid: 702, window_id: 9001 })).error?.code, 'target_ambiguous');
    assert.ok(h.sent('windows.list').every(([, p]) => p.layer0_only === true));
    assert.deepEqual(h.sent('control.observe'), []);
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
    assert.equal(locked.error?.code, 'screen_locked');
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

test('a look older than 60 s, or another session\'s, is not acted on', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS }, { session_id: 's2' })).error?.code, 'stale_snapshot');
    await h.advance(60_000);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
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

test('a press asks the helper at most 15 times; a window that moves after it is read at its new place, one that closes or is excluded gives no text', async () => {
  for (const turn of ['none', 'moved', 'closed', 'excluded'] as const) {
    const h = await setup();
    try {
      const id = await h.observe();
      h.hooks.onSleep = () => {
        if (turn === 'moved') h.helper['windows.list'] = ok({ windows: [{ ...WINDOWS[0], bounds: { ...WINDOWS[0].bounds, x: 5 } }] });
        if (turn === 'closed') h.helper['windows.list'] = ok({ windows: [] });
        if (turn === 'excluded') h.state.blacklist = parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] });
      };
      h.requests.length = 0;
      const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      const asked = h.requests.filter(([op]) => op !== 'control.respond').length;
      if (turn === 'none') assert.ok(asked <= 15, `${asked}: ${h.requests.map(([op]) => op)}`);
      else if (turn === 'moved') {
        const next = r.result?.snapshot_id;
        assert.equal((await h.ask('desktop_act', { snapshot_id: next, action: 'click', x: 10, y: 10 })).result?.effect, 'unverifiable');
      } else {
        assert.equal(r.error?.code, turn === 'closed' ? 'target_changed' : 'blacklisted');
        assert.ok(!('tree' in (r.result ?? {})));
      }
    } finally { h.cleanup(); }
  }
});

/** agentd's `agent_run` on /feed, of the run `run_id` in conversation c1. */
const agentRun = (phase: string, over: Record<string, unknown> = {}): StreamEvent =>
  ({ event: 'agent_run', id: null, data: JSON.stringify({ run_id: 'r1', conversation_id: 'c1', work_kind: 'foreground', phase, ...over }) });
/** agentd's `turn_accepted` on /feed: the user's line in conversation c1. */
const userLine = (over: Record<string, unknown> = {}): StreamEvent =>
  ({ event: 'turn_accepted', id: null, data: JSON.stringify({ line_id: 'l1', conversation_id: 'c1', source: 'text', trace_id: 't1', side: false, ...over }) });

test('Stop between two acts refuses the next until the user speaks to that session again; computer use shows active from the first act until the turn ends', async () => {
  const h = await setup(), chat = { session_id: 'character:c1' };
  const act = async () => h.ask('desktop_act', { snapshot_id: await h.observe(TARGET, chat), ...PRESS }, chat);
  const active = async () => {
    await h.advance(0);
    return h.host.computerUse.active;
  };
  try {
    h.host.feed(agentRun('running'));
    assert.ok((await act()).result);
    assert.equal(await active(), true);
    const next = await h.observe(TARGET, chat);
    void h.host.stopControl();
    assert.equal(await active(), false);
    assert.equal((await h.ask('desktop_act', { snapshot_id: next, ...PRESS }, chat)).error?.code, 'stopped');
    for (const line of [userLine({ side: true }), userLine({ conversation_id: 'c2' })]) h.host.feed(line);
    assert.equal((await h.ask('desktop_observe', TARGET, chat)).error?.code, 'stopped', 'a side line and another conversation\'s do not');
    assert.equal(h.sent('control.act').length, 1);
    h.host.feed(userLine());
    assert.ok((await act()).result, 'the user asked again');
    assert.equal(await active(), true);
    h.host.feed(agentRun('completed'));
    assert.equal(await active(), false);
  } finally { h.cleanup(); }
});

test('two windows with the same app and title: she acts in one only on a read naming it, once the user spoke after she was told', async () => {
  const { h } = await sameWindows(), chat = { session_id: 'character:c1' }, one = { pid: 1, window_id: 11 }, two = { pid: 2, window_id: 22 };
  const act = async (target: Record<string, unknown>, extra = chat) =>
    h.ask('desktop_act', { snapshot_id: await h.observe(target, extra), ...PRESS }, extra);
  const refused = async (what: string, target: Record<string, unknown>, extra = chat) => {
    const error = (await act(target, extra)).error;
    assert.deepEqual([error?.code, error?.dispatched, h.sent('control.act').length], ['target_ambiguous', false, 0], what);
  };
  try {
    assert.equal((await h.ask('desktop_observe', { pid: 1 }, chat)).error?.code, 'target_ambiguous', 'a pid does not say which');
    await refused('not told yet', one);
    await refused('the same act again', one);
    h.host.feed(userLine({ side: true }));
    await refused('a side line', one);
    // The user's answer comes after the turn that asked ended.
    h.host.feed(agentRun('completed'));
    await h.ask('desktop_release', {}, chat);
    h.host.feed(userLine());
    await refused('a session with no lines on the feed', one, { session_id: 'own-1' });
    assert.ok((await act(two)).result, 'the user spoke since');
    assert.ok((await act(one)).result);
    assert.ok((await act({ pid: 4, window_id: 44 })).result, 'another app\'s window with the same title is no lookalike');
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

for (const [name, interrupt, code] of [
  ['Stop', (h: Awaited<ReturnType<typeof setup>>) => void h.host.stopControl(), 'stopped'],
  ['the user\'s input', (h: Awaited<ReturnType<typeof setup>>) => h.host.event('input.activity', { kind: 'key' }), 'user_paused'],
  ['desktop_cancel', (h: Awaited<ReturnType<typeof setup>>) => void h.ask('desktop_cancel'), 'stopped'],
  ['agentd going away', (h: Awaited<ReturnType<typeof setup>>) => h.host.agentd(false), 'stopped'],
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
      assert.ok(await until(1, () => h.sent('control.act').length > 0));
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
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'input_monitor_unavailable');
    watchOk = true;
    // Input before the watch started was never counted: that look cannot show the user did nothing since.
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.deepEqual(h.sent('control.act'), []);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
  } finally { h.cleanup(); }
});

test('an act that timed out at the helper may have acted: it is not retried and its snapshot is stale', async () => {
  const h = await setup({ helper: { 'control.act': err('helper_timeout') } });
  try {
    const id = await h.observe();
    const lost = (await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error;
    // agentd takes `dispatched: false` as proof that nothing was done.
    assert.deepEqual([lost?.code, lost?.dispatched], ['native_error', undefined]);
    assert.equal(h.sent('control.act').length, 1);
    await h.advance(300);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.equal(h.sent('control.act').length, 1);
  } finally { h.cleanup(); }
});

for (const way of ['Stop', 'desktop_cancel', 'desktop_release']) {
  test(`${way} while an act still checks its window: the act sends nothing`, async () => {
    let release: () => void = () => {};
    const h = await setup();
    try {
      const id = await h.observe(), listed = h.helper['windows.list'] as (p: Record<string, unknown>) => FakeAnswer;
      h.helper['windows.list'] = (p) => new Promise((resolve) => { release = () => resolve(listed(p)); });
      const before = h.sent('windows.list').length;
      const acting = h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      assert.ok(await until(1, () => h.sent('windows.list').length > before));
      if (way === 'Stop') void h.host.stopControl();
      else void h.ask(way);
      h.helper['windows.list'] = listed;
      release();
      assert.equal((await acting).error?.code, 'stopped');
      assert.deepEqual(h.sent('control.act'), []);
      const next = await h.ask('desktop_observe', TARGET);
      assert.equal(next.error?.code, way === 'Stop' ? 'stopped' : undefined, 'only a Stop refuses what the session asks next');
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

test('an answer for a helper that went never reaches the new helper\'s same connection', async () => {
  let release: (() => void) | undefined;
  const h = await setup({ helper: { 'apps.running': () => new Promise((resolve) => { release = () => resolve(ok({ apps: APPS })); }) } });
  try {
    const served = h.host.serve(1, { id: 'old', method: 'desktop_observe', session_id: 's1', params: { target: TARGET } });
    assert.ok(await until(1, () => release !== undefined));
    h.host.helper(false);
    h.host.helper(true);
    h.helper['apps.running'] = ok({ apps: APPS });
    release!();
    await served;
    assert.deepEqual(h.sent('control.respond'), []);
  } finally { h.cleanup(); }
});

test('the control token is readable by this user only, changes with each helper and goes when the host stops', async () => {
  const h = await setup();
  try {
    const tokenFile = controlTokenPath(h.endpoint, ''), first = readFileSync(tokenFile, 'utf8');
    assert.equal(first, h.sent('control.listen')[0][1].token);
    if (shellPlatform() === 'mac') {
      assert.deepEqual([statSync(tokenFile).mode & 0o777, statSync(dirname(tokenFile)).mode & 0o777], [0o600, 0o700]);
    }
    h.host.helper(false);
    assert.equal(existsSync(tokenFile), false);
    h.host.helper(true);
    await h.advance(0);
    assert.notEqual(readFileSync(tokenFile, 'utf8'), first);
    await h.host.stop();
    assert.equal(existsSync(tokenFile), false);
  } finally { h.cleanup(); }
});

test('secure input the helper does not know is asked once more; only a known false lets the shell read or act', async () => {
  const h = await setup();
  try {
    for (const method of ['desktop_observe', 'desktop_act'] as const) {
      for (const [answers, goes] of [[[null, false], true], [[null, null], false], [[null, true], false], [[true], false]] as const) {
        h.helper['attention.sample'] = ok({ ts: 0, front: null, locked: false, secure_input: false });
        const params = method === 'desktop_observe' ? TARGET : { snapshot_id: await h.observe(), ...PRESS };
        let n = 0;
        h.helper['attention.sample'] = () => ok({ ts: 0, front: null, locked: false, secure_input: answers[Math.min(n++, answers.length - 1)] });
        assert.equal((await h.ask(method, params)).error?.code, goes ? undefined : 'secure_input', `${method} ${JSON.stringify(answers)}`);
      }
    }
  } finally { h.cleanup(); }
});

test('Stop: an act waiting on the helper sends nothing after it, and the session stays stopped until agentd releases it or goes', async () => {
  const h = await setup(), list = h.helper['windows.list'];
  try {
    for (const ends of ['release', 'agentd'] as const) {
      const id = await h.observe();
      let release: () => void = () => {};
      h.helper['windows.list'] = () => new Promise((resolve) => { release = () => resolve(ok({ windows: WINDOWS })); });
      const acting = h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      await settle(20);
      void h.host.stopControl();
      release();
      assert.equal((await acting).error?.code, 'stopped');
      assert.deepEqual(h.sent('control.act'), []);
      h.helper['windows.list'] = list;
      assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'stopped');
      if (ends === 'release') await h.ask('desktop_release');
      else h.host.agentd(false);
      assert.ok(await h.observe(), ends);
    }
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

test('an act ends every look of its session and every session\'s look at that window, not another session\'s at another window', async () => {
  const h = await setup(), notes = { pid: 800, window_id: 77 }, guide = { session_id: 'guide' };
  const code = async (snapshot_id: string, extra = {}) => (await h.ask('desktop_act', { snapshot_id, ...PRESS }, extra)).error?.code;
  try {
    const mine = await h.observe(notes), id = await h.observe(), theirs = await h.observe(TARGET, guide), elsewhere = await h.observe(notes, guide);
    assert.equal(await code(id), undefined);
    assert.deepEqual([await code(mine), await code(theirs, guide), await code(elsewhere, guide)], ['stale_snapshot', 'stale_snapshot', undefined]);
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

test('a control.listen that failed leaves the token file of another running instance', async () => {
  const h = await setup({ helper: { 'control.listen': err('already_running') } });
  try {
    const token = controlTokenPath(h.endpoint, '');
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, 'theirs');
    await h.host.stop();
    assert.equal(readFileSync(token, 'utf8'), 'theirs');
  } finally { h.cleanup(); }
});

test('the fifth request at once is refused, not queued past the time agentd waits for it; a cancel still gets through', async () => {
  let let_go = () => {};
  const held = new Promise<void>((resolve) => { let_go = resolve; });
  const t = await setup({ helper: { 'control.observe': async () => { await held; return err('timeout'); } } });
  const reads = ['s1', 's2', 's3', 's4'].map((session_id) => t.ask('desktop_observe', TARGET, { session_id }));
  await settle(20);
  const now = (reply: Promise<Reply>) => Promise.race([reply, settle(20)]);
  const fifth = await now(t.ask('desktop_observe', TARGET, { session_id: 's5' }));
  const cancelled = await now(t.ask('desktop_cancel', {}, { session_id: 's4' }));
  let_go();
  await Promise.all(reads);
  assert.equal(fifth?.error?.code, 'bridge_busy');
  assert.ok(cancelled?.result);
  assert.notEqual((await t.ask('desktop_observe', TARGET, { session_id: 's5' })).error?.code, 'bridge_busy');
  t.cleanup();
});
