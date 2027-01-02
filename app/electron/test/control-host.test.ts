import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { type BlacklistRules, parseBlacklist } from '../src/common/attention.ts';
import { err, type FakeAnswer, ok } from './fake-helper.ts';
import type { ControlTarget } from '../src/common/computer-control.ts';
import { ControlHost } from '../src/main/control/host.ts';
import { settle, until } from './wait.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({});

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
const support = mkdtempSync(join(tmpdir(), 'cc-'));
after(() => rmSync(support, { recursive: true, force: true }));
let serial = 0;

async function setup(o: { helper?: Record<string, Answer>; plugins?: { read: boolean; act: boolean; images: boolean }; blacklist?: BlacklistRules;
  sharedCrop?: (target: ControlTarget) => Promise<string | null>; } = {}) {
  const endpoint = join(support, `${++serial}.sock`);
  let clock = 1_763_539_200_000;
  const state = { plugins: o.plugins ?? { read: true, act: true, images: true }, blacklist: o.blacklist ?? NO_RULES, panel: false };
  const requests: [string, Record<string, unknown>][] = [];
  let lastConn = 0;
  /** agentd's waiting requests by the helper's connection id. */
  const replies = new Map<number, (reply: Reply) => void>();
  let observed = 0, ids = 0;
  /** The host's waits in ms; each moves the fake clock on and then calls `onSleep`. */
  const sleeps: number[] = [], inputs: string[] = [], asides: string[] = [], scrolls: unknown[] = [];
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
  const host = new ControlHost({
    helper: {
      request: async (op, params = {}, signal) => {
        requests.push([op, params]);
        const a = helper[op];
        if (a === undefined) return err('unsupported');
        return typeof a === 'function' ? a(params, signal) : a;
      },
    },
    endpoint, input: phase => inputs.push(phase), aside: (_run, input) => asides.push(input), scrolled: at => scrolls.push(at),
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
      host.event('control.request', { conn: lastConn, request });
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
  return { host, ask, inputs, asides, scrolls, advance, observe, sent, requests, state, endpoint, helper, sleeps, hooks,
    get clock() { return clock; } };
}

test('a named pid starts all three reads together but a rejected window list cannot outrank an app or privacy refusal', async () => {
  const running = Promise.withResolvers<FakeAnswer>();
  const h = await setup({ helper: { 'apps.running': () => running.promise,
    'attention.sample': ok({ locked: false, secure_input: true }),
    'windows.list': async () => { throw new Error('window list failed'); } } });
  try {
    const reading = h.ask('desktop_observe', TARGET);
    await settle();
    const started = [h.sent('attention.sample').length, h.sent('windows.list').length];
    running.resolve(ok({ apps: APPS }));
    assert.equal((await reading).error?.code, 'secure_input');
    assert.deepEqual(started, [1, 1]);
    h.helper['apps.running'] = err('permission_denied');
    h.helper['attention.sample'] = async () => { throw new Error('sample failed'); };
    assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'ax_permission_required');
    assert.deepEqual(h.sent('control.observe'), []);
  } finally { await h.host.stop(); }
});

test('an app refusal needs no answer from a slower speculative window read', async () => {
  const list = Promise.withResolvers<FakeAnswer>();
  const h = await setup({ helper: { 'windows.list': () => list.promise } });
  try {
    const result = h.ask('desktop_observe', { pid: OWN });
    assert.equal((await Promise.race([result, settle(5)]))?.error?.code, 'target_ambiguous');
  } finally {
    list.resolve(ok({ windows: [] }));
    await h.host.stop();
  }
});

test('desktop_status lists no blacklisted app and no window whose title is refused', async () => {
  const h = await setup({ blacklist: parseBlacklist({ bundle_ids: ['com.apple.Notes'], titles: ['notes.txt'] }) });
  try {
    assert.equal((await h.ask('desktop_status', { target: { bundle_id: 'com.apple.Notes' } })).error?.code, 'blacklisted');
    assert.deepEqual((await h.ask('desktop_status', { target: TARGET })).result?.windows, []);
  } finally { await h.host.stop(); }
});

test('with computer use on an act goes through and what a look reads comes back', async () => {
  const h = await setup();
  try {
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true });
    assert.equal(r.result?.tree, 'e0 window notes.txt\n\te1 text field To = write to a@b.com');
    assert.equal(r.result?.selected_text, 'a@b.com');
    const act = await h.ask('desktop_act', { snapshot_id: r.result?.snapshot_id, action: 'set_value', element_id: 'e1', text: 'hi' });
    assert.deepEqual([act.result?.effect, h.sent('control.act').length], ['confirmed', 1]);
    assert.deepEqual(h.inputs, []);
  } finally { await h.host.stop(); }
});

test('only 屏幕识读 on: windows are read, no act goes out; with neither on nothing is read', async () => {
  const h = await setup({ plugins: { read: true, act: false, images: true } });
  try {
    const id = await h.observe();
    const act = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.deepEqual([act.error?.code, act.error?.dispatched], ['disabled', false]);
    h.state.plugins = { read: false, act: false, images: true };
    const reads = h.requests.filter(([op]) => op !== 'control.respond').length;
    for (const [method, params] of [['desktop_observe', TARGET], ['desktop_act', { snapshot_id: id, ...PRESS }]] as const) {
      assert.equal((await h.ask(method, params)).error?.code, 'disabled', method);
    }
    assert.equal(h.requests.filter(([op]) => op !== 'control.respond').length, reads);
    assert.deepEqual(h.sent('control.act'), []);
  } finally { await h.host.stop(); }
});

test('with 附带截图 off an observe that asks for the image gives the controls alone and says why, turned off during the read too', async () => {
  const off = { read: true, act: true, images: false };
  const h = await setup({ plugins: off });
  try {
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true, include_image: true });
    assert.equal(h.sent('control.observe')[0][1].include_image, false);
    assert.equal(r.result?.tree, 'e0 window notes.txt\n\te1 text field To = write to a@b.com');
    assert.deepEqual([r.result?.image, r.result?.image_withheld], [undefined, 'screenshots_off']);
    h.state.plugins = { ...off, images: true };
    const observe = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer;
    h.helper['control.observe'] = (p) => { h.state.plugins = off; return observe(p); };
    const raced = await h.ask('desktop_observe', { ...TARGET, include_image: true });
    assert.deepEqual([raced.result?.image, raced.result?.image_withheld], [undefined, 'screenshots_off']);
  } finally { await h.host.stop(); }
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
  } finally { await h.host.stop(); }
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
  } finally { await h.host.stop(); }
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
    } finally { await h.host.stop(); }
  });
}

test('screen reading turned off while the shared picture is cut a last time sends neither the picture nor the text; left on, both go', async () => {
  for (const off of [true, false]) {
    let cuts = 0;
    const h = await setup({ plugins: { read: true, act: true, images: false }, sharedCrop: async () => {
      if (++cuts === 3 && off) h.state.plugins = { read: false, act: false, images: false };
      return 'shared-crop-pixels';
    } });
    try {
      const r = await h.ask('desktop_observe', { ...TARGET, include_text: true, include_image: true });
      assert.equal(cuts, 3);
      assert.equal(r.error?.code, off ? 'disabled' : undefined);
      assert.deepEqual(['shared-crop-pixels', 'a@b.com'].map((private_) => JSON.stringify(r).includes(private_)), [!off, !off]);
    } finally { await h.host.stop(); }
  }
});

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
  } finally { await h.host.stop(); }
});

test('a shared window that is blacklisted, or blacklisted during the read, gives no picture and is not cut out', async () => {
  const shared = sharing();
  const notes = parseBlacklist({ titles: ['notes.txt'] });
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
  } finally { await h.host.stop(); }
});

test('a shared window blacklisted while its picture is cut a last time gives neither the picture nor its text', async () => {
  let cuts = 0;
  const h = await setup({ plugins: { read: true, act: true, images: false }, sharedCrop: async () => {
    if (++cuts < 3) return 'shared-crop-pixels';
    h.state.blacklist = parseBlacklist({ titles: ['notes.txt'] });
    return null;
  } });
  try {
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true, include_image: true });
    assert.deepEqual([cuts, r.error?.code], [3, 'blacklisted']);
    assert.ok(!JSON.stringify(r).includes('a@b.com'));
  } finally { await h.host.stop(); }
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
  } finally { await h.host.stop(); }
});

test('a collaboration\'s step excludes another session\'s acts until release, without blocking its new reads', async () => {
  const h = await setup({ helper: { 'control.input': INPUT } }), other = { session_id: 'second' };
  try {
    assert.ok((await h.ask('desktop_input', { step: CLICK })).result);
    const second = await h.observe(TARGET, other);
    assert.equal((await h.ask('desktop_act', { snapshot_id: second, ...PRESS }, other)).error?.code, 'desktop_busy');
    assert.equal(h.sent('control.act').length, 0);
    await h.ask('desktop_release');
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(TARGET, other), ...PRESS }, other)).result?.action_id);
    assert.equal(h.sent('control.act').length, 1);
  } finally { await h.host.stop(); }
});

test('a pointer move after the look pauses the act, a nudge too', async () => {
  for (const motion of ['nudge', 'continuous', 'drag', undefined]) {
    const h = await setup();
    try {
      const id = await h.observe();
      h.host.event('input.activity', { kind: 'move', motion });
      const attempt = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      assert.equal(attempt.error?.code, 'user_paused');
      assert.equal(h.sent('control.act').length, 0);
    } finally { await h.host.stop(); }
  }
});

test('act: within USER_QUIET_MS of the user\'s last key, click or scroll nothing is sent and the act is user_paused', async () => {
  const h = await setup();
  try {
    const first = await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS });
    assert.ok(first.result);
    h.host.event('input.activity', { kind: 'scroll' });
    await h.advance(200);
    assert.equal((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).error?.code, 'user_paused');
    assert.equal(h.sent('control.act').length, 1);
    await h.advance(200);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
    assert.equal(h.sent('control.act').length, 2);
  } finally { await h.host.stop(); }
});

/** A setup whose keyboard focus is in `focus`. */
const focusedIn = (focus: FakeAnswer = ok({ focus: null, app_pid: TARGET.pid })) => setup({ helper: { 'ax.focused': focus } });

test('a typed act that waited for the user\'s typing finds the keyboard focus still in this app: foreground_required, nothing sent', async () => {
  for (const focus of [ok({ focus: null, app_pid: OWN }), ok({ focus: { pid: OWN, role: 'AXTextArea', frame: { x: 0, y: 0, width: 9, height: 9 }, editable: true } })]) {
    const h = await focusedIn(focus);
    try {
      for (const ask of [{ action: 'key', key: 'return' }, { action: 'insert_text', text: 'bread' }]) {
        h.host.event('input.activity', { kind: 'key', own: true });
        const r = await h.ask('desktop_act', { snapshot_id: await h.observe(), ...ask });
        assert.equal(r.error?.code, 'foreground_required', JSON.stringify(r));
      }
      assert.equal(h.sent('control.act').length, 0);
    } finally { await h.host.stop(); }
  }
});

test('a typed act that waited for the user\'s typing finds another control focused than the one it was read with: stale_snapshot, nothing sent', async () => {
  const h = await focusedIn();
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
  } finally { await h.host.stop(); }
});

/** The collaboration bar holds the focus until the fake clock reaches `until`. */
const barUntil = (h: Awaited<ReturnType<typeof setup>>, until: number) => {
  h.state.panel = true;
  h.hooks.onSleep = () => { if (h.clock >= until) h.state.panel = false; };
};

test('the user goes back to the bar while the target is read again: user_typing, nothing sent', async () => {
  const h = await focusedIn();
  try {
    const id = await h.observe();
    barUntil(h, h.clock + 600);
    const read = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer;
    h.helper['control.observe'] = (p) => { h.hooks.onSleep = () => {}; h.state.panel = true; return read(p); };
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 'return' });
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['user_typing', false], JSON.stringify(r));
    assert.equal(h.sent('control.act').length, 0);
  } finally { await h.host.stop(); }
});

test('a click on the bar takes the front from an act on its way: user_typing, nothing sent', async () => {
  const h = await focusedIn();
  try {
    const id = await h.observe();
    h.helper['control.act'] = () => { h.state.panel = true; return err('foreground_required'); };
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['user_typing', false], JSON.stringify(r));
  } finally { await h.host.stop(); }
});

test('computer use turned off while a typed act waits for the user\'s typing: nothing is sent, the refusal is the one for act off', async () => {
  const h = await focusedIn();
  try {
    const id = await h.observe();
    h.host.event('input.activity', { kind: 'key', own: true });
    h.hooks.onSleep = () => { h.state.plugins = { read: true, act: false, images: true }; };
    const r = await h.ask('desktop_act', { snapshot_id: id, action: 'insert_text', text: 'bread' });
    assert.equal(h.sent('control.act').length, 0);
    const off = await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'insert_text', text: 'bread' });
    assert.deepEqual(r.error, off.error);
    assert.deepEqual([r.error?.code, r.error?.dispatched], ['disabled', false]);
  } finally { await h.host.stop(); }
});

test('an act whose checks took too long is not sent', async () => {
  const h = await focusedIn();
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
    assert.equal(r.error?.message, '观察和确认窗口耗时过长，本次操作没有发送；请重新观察后再试');
    assert.equal(h.sent('control.act').length, 0);
  } finally { await h.host.stop(); }
});

test('an act that waited its turn behind another run\'s slow request is still sent', async () => {
  const h = await setup(), read = h.helper['control.observe'] as (p: Record<string, unknown>) => FakeAnswer;
  try {
    const id = await h.observe();
    h.helper['control.observe'] = async (p) => {
      h.helper['control.observe'] = read;
      await h.advance(5000);
      return read(p);
    };
    const slow = h.ask('desktop_observe', { pid: 800, window_id: 77 }, { session_id: 's2' });
    const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
    await slow;
    assert.equal(r.result?.effect, 'unverifiable', JSON.stringify(r));
  } finally { await h.host.stop(); }
});

test('blacklisted apps and window titles and this shell are never observed', async () => {
  const h = await setup({ blacklist: parseBlacklist({ bundle_ids: ['com.apple.Notes'], titles: ['notes.txt'] }) });
  try {
    assert.equal((await h.ask('desktop_observe', { pid: 800, window_id: 77 })).error?.code, 'blacklisted');
    assert.equal((await h.ask('desktop_observe', { pid: OWN, window_id: 10 })).error?.code, 'target_ambiguous');
    assert.equal((await h.ask('desktop_observe', { bundle_id: 'local.agenticcomplex.companion' })).error?.code, 'target_ambiguous');
    h.state.blacklist = NO_RULES;
    await h.observe();
    h.state.blacklist = parseBlacklist({ titles: ['notes.txt'] });
    const r = await h.ask('desktop_observe', TARGET);
    assert.equal(r.error?.code, 'blacklisted');
    assert.equal(r.error?.message, '此窗口标题被排除');
    assert.equal(h.sent('control.observe').length, 1);
  } finally { await h.host.stop(); }
});

test('a program outside an app bundle is read and pressed by its name, until the exclusion list names it', async () => {
  const h = await setup({ helper: { 'apps.running': ok({ apps: [{ pid: 702, name: 'viewer', app_id: null, path: '/opt/tools/viewer', regular: true }] }) } });
  try {
    const seen = await h.ask('desktop_observe', { bundle_id: 'viewer' });
    assert.deepEqual([seen.error, seen.result?.app_names], [undefined, ['viewer']]);
    assert.equal((await h.ask('desktop_act', { snapshot_id: seen.result!.snapshot_id, ...PRESS })).error, undefined);
    const { snapshot_id } = (await h.ask('desktop_observe', { pid: 702 })).result!;
    h.state.blacklist = parseBlacklist({ app_names: ['Viewer'] });
    assert.equal((await h.ask('desktop_act', { snapshot_id, ...PRESS })).error?.code, 'blacklisted');
    assert.equal((await h.ask('desktop_observe', { pid: 702 })).error?.code, 'blacklisted');
  } finally { await h.host.stop(); }
});

test('a page in Safari is read, clicked and filled whatever its private state, unless it is known private, excluded or unread', async () => {
  const page = (url_host: string | null, incognito: boolean | null) => ok({ url_host, incognito, window_id: 55 });
  const SAFARI = { pid: 900, window_id: 55 };
  const h = await setup({ blacklist: parseBlacklist({ domains: ['bank.com'] }), helper: { 'browser.front_tab': page('docs.com', null) } });
  try {
    for (const [tab, code] of [[page('docs.com', null), null], [page('docs.com', false), null], [page('', null), null], [page('docs.com', true), 'private_window'],
      [page('www.bank.com', null), 'blacklisted'], [page(null, null), 'page_unreadable'], [ok({ url_host: 'docs.com', incognito: false, window_id: 56 }), 'page_unreadable'],
      [err('ax_timeout'), 'page_unreadable']] as const) {
      h.helper['browser.front_tab'] = tab;
      assert.equal((await h.ask('desktop_observe', SAFARI)).error?.code ?? null, code, JSON.stringify(tab));
      const listed = (await h.ask('desktop_status', { target: { pid: 900 } })).result?.windows as unknown[];
      assert.equal(listed.length, code === null ? 1 : 0, JSON.stringify(tab));
    }
    assert.deepEqual(h.sent('browser.front_tab').at(-1)?.[1], { app_id: 'com.apple.Safari', window_id: 55 });
    // The page is asked again right before each act.
    for (const [action, tab, code] of [[PRESS, page('docs.com', null), null], [{ action: 'set_value', element_id: 'e1', text: 'hi' }, page('docs.com', null), null],
      [PRESS, page('docs.com', true), 'private_window'], [PRESS, page('bank.com', null), 'blacklisted']] as const) {
      h.helper['browser.front_tab'] = page('docs.com', null);
      const id = await h.observe(SAFARI), acts = h.sent('control.act').length;
      h.helper['browser.front_tab'] = tab;
      const r = await h.ask('desktop_act', { snapshot_id: id, ...action });
      assert.deepEqual([r.error?.code ?? null, h.sent('control.act').length - acts], [code, code === null ? 1 : 0], JSON.stringify([action, tab]));
    }
  } finally { await h.host.stop(); }
});

test('a system dialog is not a target: only layer-0 windows are asked for, and a window outside them is refused', async () => {
  const h = await setup();
  try {
    // A permission or login dialog is not a layer-0 window: the helper's layer-0 list leaves it out.
    assert.equal((await h.ask('desktop_observe', { pid: 702, window_id: 9001 })).error?.code, 'target_ambiguous');
    assert.ok(h.sent('windows.list').every(([, p]) => p.layer0_only === true));
    assert.deepEqual(h.sent('control.observe'), []);
  } finally { await h.host.stop(); }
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
  } finally { await h.host.stop(); }
});

test('a window whose title is not readable is not observed while the blacklist has title rules', async () => {
  // windows.list's CG titles are null without Screen Recording; the AX observation would still read the window.
  const untitled = (p: Record<string, unknown>) => ok({ windows: WINDOWS.filter((w) => w.pid === p.pid).map((w) => ({ ...w, title: null })) });
  const h = await setup({ helper: { 'windows.list': untitled } });
  try {
    await h.observe();
    h.state.blacklist = parseBlacklist({ titles: ['notes.txt'] });
    const r = await h.ask('desktop_observe', { ...TARGET, include_text: true });
    assert.equal(r.error?.code, 'blacklisted');
    assert.equal(h.sent('control.observe').length, 1);
    h.state.blacklist = parseBlacklist({ bundle_ids: ['com.apple.Notes'] });
    assert.ok((await h.ask('desktop_observe', TARGET)).result);
  } finally { await h.host.stop(); }
});

test('a window title blacklisted after the observation is not acted on', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    h.state.blacklist = parseBlacklist({ titles: ['notes.txt'] });
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'blacklisted');
    assert.deepEqual(h.sent('control.act'), []);
  } finally { await h.host.stop(); }
});

test('a look older than 60 s, or another session\'s, is not acted on', async () => {
  const h = await setup();
  try {
    const id = await h.observe();
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS }, { session_id: 's2' })).error?.code, 'stale_snapshot');
    await h.advance(60_000);
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, ...PRESS })).error?.code, 'stale_snapshot');
    assert.deepEqual(h.sent('control.act'), []);
  } finally { await h.host.stop(); }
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
  } finally { await h.host.stop(); }
});

test('a window that moves after a press is read at its new place; one that closes or is excluded gives no text, and the press still counts', async () => {
  for (const turn of ['moved', 'closed', 'excluded'] as const) {
    const h = await setup();
    try {
      const id = await h.observe();
      h.hooks.onSleep = () => {
        if (turn === 'moved') h.helper['windows.list'] = ok({ windows: [{ ...WINDOWS[0], bounds: { ...WINDOWS[0].bounds, x: 5 } }] });
        if (turn === 'closed') h.helper['windows.list'] = ok({ windows: [] });
        if (turn === 'excluded') h.state.blacklist = parseBlacklist({ bundle_ids: ['com.apple.TextEdit'] });
      };
      const r = await h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      if (turn === 'moved') {
        const next = r.result?.snapshot_id;
        assert.equal((await h.ask('desktop_act', { snapshot_id: next, action: 'click', x: 10, y: 10 })).result?.effect, 'unverifiable');
      } else {
        assert.deepEqual([r.result?.effect, r.result?.readback_error], ['unverifiable', turn === 'closed' ? 'target_changed' : 'blacklisted'], JSON.stringify(r));
        assert.ok(!('tree' in r.result!));
        h.helper['windows.list'] = ok({ windows: WINDOWS });
        h.state.blacklist = NO_RULES;
        await h.observe();
        assert.ok(!('previous' in h.sent('control.observe').at(-1)![1]), 'agentd never got the read before');
      }
    } finally { await h.host.stop(); }
  }
});

test('Stop between two acts refuses every run that began before it, also one that first asks after; a later run acts, and computer use shows active from a run\'s first act to its end', async () => {
  const h = await setup(), run = (id: string, started_at: number) => ({ session_id: `character:${id}`, started_at });
  const one = run('r1', h.clock), side = run('r2', h.clock);
  const act = async (of: Record<string, unknown>) => h.ask('desktop_act', { snapshot_id: await h.observe(TARGET, of), ...PRESS }, of);
  const active = async () => {
    await h.advance(0);
    return h.host.computerUse.active;
  };
  try {
    assert.ok((await act(one)).result);
    assert.equal(await active(), true);
    void h.host.stopControl();
    assert.equal(await active(), false);
    await h.ask('desktop_release', {}, one);
    for (const old of [side, one]) assert.equal((await h.ask('desktop_observe', TARGET, old)).error?.code, 'stopped');
    await h.advance(1);
    const next = run('r3', h.clock);
    assert.ok((await act(next)).result, 'the user asked again');
    assert.equal(await active(), true);
    await h.ask('desktop_release', {}, next);
    assert.equal(await active(), false);
  } finally { await h.host.stop(); }
});

test('a collaboration request waits 400 ms after the user\'s mouse or keys, and is the user\'s after 20 s in a row', async () => {
  for (const [data, input] of [[{ kind: 'mouse_down', button: 'left' }, 'press'], [{ kind: 'move', motion: 'drag' }, 'drag'],
    [{ kind: 'key' }, 'key'], [{ kind: 'scroll' }, 'scroll']] as const) {
    const h = await setup();
    try {
      assert.deepEqual((await h.ask('desktop_watch')).result, {});
      // The drag's press came before the watch.
      h.host.event('input.activity', { ...data });
      assert.deepEqual(h.asides, [input]);
      assert.equal((await h.ask('desktop_observe', TARGET)).error?.code, 'user_paused');
      const from = h.clock;
      assert.deepEqual((await h.ask('desktop_watch', { aside: true })).result, {});
      assert.equal(h.clock - from, 400, JSON.stringify(data));
      assert.ok(await h.observe());
    } finally { await h.host.stop(); }
  }
  for (const [seconds, code] of [[3, undefined], [25, 'user_paused']] as const) {
    const h = await setup();
    try {
      await h.ask('desktop_watch');
      for (let s = 0; s <= seconds; s += 1) {
        h.host.event('input.activity', { kind: 'key' });
        for (let ms = 0; s < seconds && ms < 1000; ms += 250) {
          h.host.event('input.activity', { kind: 'key' });
          await h.advance(250);
        }
      }
      assert.equal((await h.ask('desktop_watch', { aside: true })).error?.code, code, `${seconds} s`);
    } finally { await h.host.stop(); }
  }
});

test('a press long after a refused typed act is an aside of its own, not the end of one', async () => {
  const h = await setup();
  try {
    await h.ask('desktop_watch');
    const id = await h.observe();
    h.host.event('input.activity', { kind: 'key', own: true });
    h.hooks.onSleep = () => h.host.event('input.activity', { kind: 'key', own: true });
    h.state.panel = true;
    assert.equal((await h.ask('desktop_act', { snapshot_id: id, action: 'key', key: 'return' })).error?.code, 'user_typing');
    h.hooks.onSleep = () => {};
    assert.deepEqual((await h.ask('desktop_watch', { aside: true })).result, {});
    await h.advance(21_000);
    h.host.event('input.activity', { kind: 'mouse_down' });
    assert.deepEqual((await h.ask('desktop_watch', { aside: true })).result, {});
  } finally { await h.host.stop(); }
});

test('the input watch ends with the last run, also after a helper crash and by agentd\'s feed alone', async () => {
  for (const crash of [true, false]) {
    const h = await setup(), run = { session_id: 'character:r1' };
    try {
      assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(TARGET, run), ...PRESS }, run)).result);
      if (crash) {
        h.host.helper(false);
        h.host.helper(true);
        await h.observe(TARGET, { session_id: 'other' });
        await h.ask('desktop_release', {}, { session_id: 'other' });
      } else h.host.feed({ id: '1', event: 'agent_run', data: JSON.stringify({ run_id: 'r1', phase: 'completed' }) });
      await h.advance(0);
      assert.deepEqual(h.sent('input.watch').at(-1)![1], { enabled: false }, `crash=${crash}`);
      h.host.event('input.activity', { kind: 'key' });
      assert.equal(h.host.computerUse.active, false);
    } finally { await h.host.stop(); }
  }
});

test('Escape alone begins no aside, and a Stop ends the wait for the user at once', async () => {
  const h = await setup();
  try {
    await h.ask('desktop_watch');
    h.host.event('input.activity', { kind: 'key', key: 'escape' });
    assert.ok(await h.observe());
    h.host.event('input.activity', { kind: 'key' });
    h.hooks.onSleep = () => void h.host.stopControl();
    assert.equal((await h.ask('desktop_watch', { aside: true })).error?.code, 'stopped');
  } finally { await h.host.stop(); }
});

/** What stops a collaboration only while she counts down. */
const SLIGHT = [{ kind: 'key', key: 'escape' }, { kind: 'move' }, { kind: 'move', motion: 'nudge' }, { kind: 'move', motion: 'continuous' },
  { kind: 'move', motion: 'nudge', own: true }, { kind: 'move', motion: 'continuous', own: true }];

test('while she counts down to an act any move, over her own windows too, and a single Escape are the user\'s, and with her next step no more', async () => {
  for (const data of SLIGHT) {
    const h = await setup({ helper: { 'control.input': INPUT } });
    try {
      await h.ask('desktop_watch');
      await h.ask('desktop_input', { step: { kind: 'move', x: 100, y: 100 }, hold: true });
      await h.ask('desktop_input', { step: CLICK });
      h.host.event('input.activity', data);
      assert.deepEqual(h.asides, []);
      await h.ask('desktop_input', { step: { kind: 'move', x: 100, y: 100 }, hold: true });
      h.host.event('input.activity', data);
      assert.equal(h.asides.length, 1);
      assert.equal((await h.ask('desktop_input', { step: CLICK })).error?.code, 'user_paused');
    } finally { await h.host.stop(); }
  }
});

test('a move during a countdown stops the act also when a busy computer tells of it after the countdown', async () => {
  for (const data of SLIGHT) {
    const h = await setup({ helper: { 'control.input': INPUT } });
    try {
      await h.ask('desktop_watch');
      await h.ask('desktop_input', { step: { kind: 'move', x: 100, y: 100 }, hold: true });
      for (const kinds of [['hold'], []]) h.host.feed({ id: null, event: 'annotations', data: JSON.stringify({ annotations: kinds.map(kind => ({ id: 'm1', kind })) }) });
      h.host.event('input.activity', data);
      assert.equal(h.asides.length, 1, JSON.stringify(data));
      assert.equal((await h.ask('desktop_input', { step: CLICK })).error?.code, 'user_paused');
    } finally { await h.host.stop(); }
  }
});

test('a countdown that ran out, or that the user called off, leaves moves and a single Escape alone again', async () => {
  const ring = (kind: string | null) => ({ id: null, event: 'annotations', data: JSON.stringify({ annotations: kind === null ? [] : [{ id: 'm1', kind }] }) });
  for (const data of SLIGHT) for (const off of [false, true]) {
    const h = await setup({ helper: { 'control.input': INPUT } });
    try {
      await h.ask('desktop_watch');
      await h.ask('desktop_input', { step: { kind: 'move', x: 100, y: 100 }, hold: true });
      // What she drew before still goes away.
      for (const kind of ['note', null, 'hold']) h.host.feed(ring(kind));
      if (off) {
        h.host.event('input.activity', data);
        assert.equal(h.asides.length, 1);
        assert.ok((await h.ask('desktop_watch', { aside: true })).result);
      } else {
        h.host.feed(ring(null));
        await h.advance(500);
      }
      h.host.event('input.activity', data);
      assert.equal(h.asides.length, off ? 1 : 0, JSON.stringify([data, off]));
    } finally { await h.host.stop(); }
  }
});

test('the step she counted down to is not sent when the window there moved, went or got covered meanwhile', async () => {
  const [notes, groceries, bank, own] = WINDOWS, KEY = { kind: 'key', key: 'return' }, moved = { ...notes, bounds: { ...notes.bounds, x: 30 } };
  const alert = { ...groceries, window_id: 12, bounds: { x: 50, y: 50, width: 200, height: 200 } };
  for (const [name, windows, step, code] of [
    ['as it was', WINDOWS, CLICK],
    ['moved', [moved, groceries, bank, own], CLICK, 'target_changed'],
    ['gone', [groceries, bank, own], CLICK, 'target_changed'],
    ['covered', [alert, ...WINDOWS], CLICK, 'target_changed'],
    ['covered by a system prompt', [{ ...alert, layer: 8 }, ...WINDOWS], CLICK, 'target_changed'],
    ['a tooltip or her own ring over it', [{ ...alert, layer: 1 }, { ...alert, pid: OWN }, ...WINDOWS], CLICK],
    ['another one in front, beside it', [{ ...alert, bounds: { ...alert.bounds, x: 600 } }, ...WINDOWS], CLICK],
    ['the keys would go to that one', [{ ...alert, bounds: { ...alert.bounds, x: 600 } }, ...WINDOWS], KEY, 'target_changed'],
  ] as const) for (const counted of [true, false]) {
    const h = await setup({ helper: { 'control.input': INPUT } });
    try {
      await h.ask('desktop_watch');
      await h.ask('desktop_input', { step: { kind: 'move', x: 100, y: 100 }, hold: true });
      h.helper['windows.list'] = ok({ windows });
      const r = await h.ask('desktop_input', { step, counted }), refused = counted && code !== undefined;
      assert.deepEqual([r.error?.code, r.error?.dispatched], refused ? [code, false] : [undefined, undefined], `${name}, ${counted}`);
      assert.equal(h.sent('control.input').length, refused ? 1 : 2, name);
      assert.ok((await h.ask('desktop_input', { step })).result, 'the next one is of a newer picture');
    } finally { await h.host.stop(); }
  }
});

test('she is at work between two direct steps and during a countdown, until her request is over', async () => {
  for (const end of ['desktop_release', 'desktop_cancel']) {
    const h = await setup({ helper: { 'control.input': INPUT } });
    try {
      await h.ask('desktop_watch');
      assert.equal(h.host.computerUse.active, false);
      for (const hold of [false, true]) {
        await h.ask('desktop_input', { step: { kind: 'move', x: 100, y: 100 }, hold });
        assert.equal(h.host.computerUse.active, true);
      }
      await h.ask(end);
      await settle(5);
      assert.equal(h.host.computerUse.active, false, end);
    } finally { await h.host.stop(); }
  }
});

test('a window of the app whose title cannot be read does not make her ask which one, nor marks the named one as a double', async () => {
  const { h, all } = await sameWindows(), chat = { session_id: 'character:c1' };
  (all.windows[1] as { title: string | null }).title = null;
  try {
    const listed = (await h.ask('desktop_status', { target: { pid: 1 } }, chat)).result?.windows as Record<string, unknown>[];
    assert.deepEqual(listed.map((w) => [w.window_id, w.same_title]), [[11, undefined]]);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe({ pid: 1 }, chat), ...PRESS }, chat)).result);
  } finally { await h.host.stop(); }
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

test('of two same windows she acts in the one she names at once; without a name neither is read, and the list marks both', async () => {
  const { h, form } = await sameWindows({ blacklist: parseBlacklist({ app_names: ['Secret Form'] }) }, { 2: 'Secret Form' });
  const own = (w: ReturnType<typeof form>) => ({ window_id: w.window_id, pid: w.pid, bundle_id: w.app_id, bounds: w.bounds, same_title: true });
  try {
    assert.equal((await h.ask('desktop_observe', { pid: 1 })).error?.code, 'target_ambiguous', 'a pid does not say which');
    assert.deepEqual((await h.ask('desktop_status', { target: { pid: 1 } })).result?.windows, [own(form(1, 11))], 'the rules hide the other');
    h.state.blacklist = NO_RULES;
    assert.deepEqual((await h.ask('desktop_status', { target: { pid: 1 } })).result?.windows, [own(form(1, 11)), own(form(2, 22))]);
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe({ pid: 1, window_id: 11 }), ...PRESS })).result);
    const titled = h.sent('windows.list').filter(([, p]) => p.include_titles === true);
    assert.ok(titled.length > 0 && titled.every(([, p]) => p.pid === 1 || p.pid === 2), JSON.stringify(titled));
  } finally { await h.host.stop(); }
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
      await h.host.stop();
    }
  });
}

const CLICK = { kind: 'click', x: 100, y: 100 }, INPUT = ok({ at: 12.5, snapped: { x: 90, y: 95, role: 'AXButton', label: 'Save' } });

test('desktop_input sends its step at once: no app, window or control is read before it or after it', async () => {
  const h = await setup({ helper: { 'control.input': INPUT } });
  try {
    await h.ask('desktop_watch');
    const from = h.requests.length;
    const r = await h.ask('desktop_input', { step: CLICK });
    assert.deepEqual(r.result, { input_at: 12.5, menu: false, snapped: { x: 90, y: 95, role: 'AXButton', label: 'Save' } });
    assert.deepEqual(h.requests.slice(from).map(([op]) => op), ['windows.list', 'attention.sample', 'input.modifiers', 'control.input', 'control.respond']);
    assert.deepEqual(h.sent('control.input')[0][1], { step: CLICK, own_pids: [OWN] });
    assert.deepEqual(h.inputs, ['sending', 'sent']);
    await h.ask('desktop_input', { step: CLICK });
    assert.equal(h.sent('windows.list').length, 2, 'the click may have opened another window');
  } finally { await h.host.stop(); }
});

test('it tells which window she scrolled, by an act or an input; not when it was refused or there was none', async () => {
  const h = await setup({ helper: { 'control.input': ok({ at: 12.5, snapped: null, window_id: 30 }) } });
  try {
    await h.ask('desktop_act', { snapshot_id: await h.observe(), action: 'scroll', x: 10, y: 10, delta_y: 120 });
    await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS });
    await h.ask('desktop_watch');
    await h.ask('desktop_input', { step: { kind: 'scroll', x: 20, y: 30, dx: 0, dy: 90 } });
    h.helper['control.input'] = INPUT;
    await h.ask('desktop_input', { step: { kind: 'scroll', x: 20, y: 30, dx: 0, dy: 90 } });
    h.helper['control.input'] = err('native_error');
    await h.ask('desktop_input', { step: { kind: 'scroll', x: 20, y: 30, dx: 0, dy: 90 } });
    assert.deepEqual(h.scrolls, [640, 30]);
  } finally { await h.host.stop(); }
});

test('desktop_input goes out whatever the window is and whatever has the keyboard, and tells of an open menu', async () => {
  const page = { ...WINDOWS[0], pid: 1, window_id: 11, app_id: 'com.google.Chrome', title: 'Private' }, menu = { ...page, window_id: 12, title: '', layer: 101 };
  const excluded = { ...WINDOWS[0], app_id: 'com.tencent.xinWeChat' };
  for (const step of [CLICK, { kind: 'key', key: 'return' }, { kind: 'text', text: 'hi' }]) {
    for (const [windows, open] of [[[page], false], [[menu, page], true], [[excluded], false]] as const) {
      const h = await setup({ blacklist: parseBlacklist({ bundle_ids: ['com.tencent.xinWeChat'] }), helper: { 'control.input': INPUT, 'windows.list': ok({ windows }),
        'browser.front_tab': ok({ url_host: null, incognito: true, window_id: 11 }),
        'attention.sample': ok({ ts: 0, front: null, locked: false, secure_input: true, focus_clear: false }) } });
      try {
        await h.ask('desktop_watch');
        assert.equal((await h.ask('desktop_input', { step })).result?.menu, open, JSON.stringify([step, windows]));
      } finally { await h.host.stop(); }
    }
  }
});

test('desktop_input is refused before anything goes out: control off, stopped, no input watch, the user at work, their bar, a locked screen', async () => {
  type H = Awaited<ReturnType<typeof setup>>;
  const key = { kind: 'key', key: 'return' };
  for (const [code, step, prepare] of [
    ['disabled', CLICK, (h: H) => { h.state.plugins = { read: true, act: false, images: true }; }],
    ['stopped', CLICK, (h: H) => { void h.host.stopControl(); }],
    ['input_monitor_unavailable', CLICK, (h: H) => { h.helper['input.watch'] = err('permission_denied'); h.host.helper(false); }],
    ['user_paused', CLICK, (h: H) => { h.host.event('input.activity', { kind: 'key' }); }],
    // They begin while the windows are listed.
    ['user_paused', CLICK, (h: H) => { const list = h.helper['windows.list'] as FakeAnswer;
      h.helper['windows.list'] = () => { h.host.event('input.activity', { kind: 'key' }); return list; }; }],
    ['user_typing', key, (h: H) => { h.state.panel = true; }],
    ...[key, CLICK].map((step) => ['screen_locked', step, (h: H) => { h.helper['attention.sample'] = ok({ ts: 0, front: null, locked: true, secure_input: false }); }] as const),
  ] as const) {
    const h = await setup({ helper: { 'control.input': INPUT, 'windows.list': ok({ windows: WINDOWS }) } });
    try {
      await h.ask('desktop_watch');
      prepare(h);
      const from = h.clock, r = await h.ask('desktop_input', { step });
      assert.deepEqual([r.error?.code, r.error?.dispatched, h.sent('control.input').length], [code, false, 0], JSON.stringify(step));
      if (code === 'user_typing') assert.equal(h.clock - from, 1500);
    } finally { await h.host.stop(); }
  }
});

test('desktop_input clicks beside a bar that has the keyboard, and types once the bar gave it back', async () => {
  const h = await setup({ helper: { 'control.input': INPUT } });
  try {
    h.state.panel = true;
    assert.ok((await h.ask('desktop_input', { step: CLICK })).result);
    h.hooks.onSleep = () => { h.state.panel = false; };
    assert.ok((await h.ask('desktop_input', { step: { kind: 'text', text: 'hi' } })).result);
    // They click into it while the windows are listed.
    const list = h.helper['windows.list'] as (p: Record<string, unknown>) => FakeAnswer;
    let clicked = false;
    h.helper['windows.list'] = (p) => { h.state.panel = !clicked; clicked = true; return list(p); };
    h.helper['control.input'] = () => { assert.equal(h.state.panel, false); return INPUT; };
    assert.ok((await h.ask('desktop_input', { step: { kind: 'text', text: 'hi' } })).result);
    assert.deepEqual(h.inputs, ['sending', 'sent', 'typing', 'sent', 'typing', 'sent']);
    // What they send her there meanwhile may change what she types.
    h.state.panel = true;
    h.hooks.onSleep = () => { h.host.event('input.activity', { kind: 'key', own: true }); h.state.panel = false; };
    assert.equal((await h.ask('desktop_input', { step: { kind: 'key', key: 'return' } })).error?.code, 'user_paused');
  } finally { await h.host.stop(); }
});

test('desktop_input waits until the user lets go of a modifier; what another task saw before it is stale', async () => {
  const h = await setup({ helper: { 'control.input': INPUT, 'input.modifiers': ok({ shift: true, control: false, meta: false, alt: false }) } });
  try {
    const seen = await h.observe(TARGET, { session_id: 's2' });
    await h.ask('desktop_watch');
    assert.deepEqual((({ code, dispatched }) => [code, dispatched])((await h.ask('desktop_input', { step: CLICK })).error!), ['user_typing', false]);
    await h.ask('desktop_watch');
    h.hooks.onSleep = () => { h.helper['input.modifiers'] = ok({ shift: false, control: false, meta: false, alt: false }); };
    assert.ok((await h.ask('desktop_input', { step: CLICK })).result);
    const act = (session_id: string) => h.ask('desktop_act', { snapshot_id: seen, ...PRESS }, { session_id });
    assert.equal((await act('s2')).error?.code, 'desktop_busy');
    await h.ask('desktop_release');
    assert.equal((await act('s2')).error?.code, 'stale_snapshot');
  } finally { await h.host.stop(); }
});

test('the user\'s input during a desktop_input stops it at the helper and is told in its answer; the next one waits for them; a Stop is an error', async () => {
  for (const stop of [false, true]) {
    const h = await setup();
    let signal: AbortSignal | undefined;
    try {
      await h.ask('desktop_watch');
      h.helper['control.input'] = (_p, s) => {
        signal = s;
        return new Promise((resolve) => { s!.addEventListener('abort', () => resolve(err('cancelled'))); });
      };
      const asked = h.ask('desktop_input', { step: { kind: 'drag', points: [[1, 1], [500, 500]] } });
      assert.ok(await until(1, () => h.sent('control.input').length > 0));
      if (stop) void h.host.stopControl();
      else h.host.event('input.activity', { kind: 'mouse_down' });
      const r = await asked;
      assert.equal(signal?.aborted, true);
      if (stop) assert.deepEqual([r.error?.code, r.error?.dispatched], ['stopped', undefined]);
      else {
        assert.deepEqual(r.result, { input_at: null, menu: false, snapped: null, user_acted: true });
        assert.equal((await h.ask('desktop_input', { step: CLICK })).error?.code, 'user_paused');
      }
    } finally { await h.host.stop(); }
  }
});

test('the user moves the mouse while a collaboration\'s input is at hand: it runs to its end, and only a button they hold makes it a drag', async () => {
  for (const pressed of [false, true]) {
    const h = await setup();
    try {
      await h.ask('desktop_watch');
      // A press and its release before, in her own window.
      for (const kind of ['mouse_down', 'mouse_up']) h.host.event('input.activity', { kind, button: 'left', own: true });
      if (pressed) h.host.event('input.activity', { kind: 'mouse_down', button: 'left', own: true });
      h.helper['control.input'] = (_p, s) => new Promise((resolve) => {
        s!.addEventListener('abort', () => resolve(err('cancelled')));
        // While her own button is down the system calls every move a drag.
        for (const motion of ['nudge', 'continuous', undefined, 'drag']) h.host.event('input.activity', { kind: 'move', motion });
        resolve(ok({ at: 5, snapped: null }));
      });
      const r = await h.ask('desktop_input', { step: { kind: 'drag', points: [[1, 1], [500, 500]] } });
      assert.deepEqual([r.result?.user_acted, h.asides], pressed ? [true, ['drag']] : [undefined, []]);
      // One from before her button went up can come after the answer.
      if (!pressed) h.host.event('input.activity', { kind: 'move', motion: 'drag' });
      const next = await h.ask('desktop_input', { step: CLICK });
      assert.equal(next.error?.code, pressed ? 'user_paused' : undefined);
      await h.advance(100);
      h.host.event('input.activity', { kind: 'move', motion: 'drag' });
      assert.deepEqual(h.asides, ['drag']);
    } finally { await h.host.stop(); }
  }
});

test('a mouse that goes on moving does not prolong a collaboration\'s wait for the user, a key does', async () => {
  for (const [data, waited] of [[{ kind: 'move', motion: 'continuous' }, 400], [{ kind: 'key' }, 2400]] as const) {
    for (const aside of [false, true]) {
      const h = await setup();
      try {
        if (aside) await h.ask('desktop_watch');
        h.host.event('input.activity', { kind: 'scroll' });
        const from = h.clock;
        let left = 5;
        h.hooks.onSleep = () => { if (left-- > 0) h.host.event('input.activity', data); };
        assert.deepEqual((await h.ask('desktop_watch', aside ? { aside } : {})).result, {});
        assert.equal(h.clock - from, waited, JSON.stringify([data, aside]));
      } finally { await h.host.stop(); }
    }
  }
});

test('a move pauses another run\'s act and leaves the input and the look of the collaboration beside it', async () => {
  const h = await setup(), other = { session_id: 's2' };
  try {
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(TARGET, other), ...PRESS }, other)).result);
    await h.ask('desktop_watch');
    const live = await h.observe(), chat = await h.observe(TARGET, other);
    h.host.event('input.activity', { kind: 'move', motion: 'continuous' });
    assert.equal((await h.ask('desktop_act', { snapshot_id: chat, ...PRESS }, other)).error?.code, 'user_paused');
    assert.ok((await h.ask('desktop_act', { snapshot_id: live, ...PRESS })).result);
    h.helper['control.input'] = (_p, signal) => {
      h.host.event('input.activity', { kind: 'move', motion: 'continuous' });
      return signal!.aborted ? err('cancelled') : INPUT;
    };
    assert.equal((await h.ask('desktop_input', { step: CLICK })).result?.input_at, 12.5);
    // The desktop is still the collaboration's.
    assert.equal((await h.ask('desktop_act', { snapshot_id: chat, ...PRESS }, other)).error?.code, 'desktop_busy');
  } finally { await h.host.stop(); }
});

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
  } finally { await h.host.stop(); }
});

test('a refused input watch is asked for again at the next read, whose snapshot can then be acted on', async () => {
  let refused = true;
  const h = await setup({ helper: { 'input.watch': () => (refused ? err('permission_denied') : ok({ watching: true })) } });
  try {
    await h.observe();
    refused = false;
    assert.ok((await h.ask('desktop_act', { snapshot_id: await h.observe(), ...PRESS })).result);
  } finally { await h.host.stop(); }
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
  } finally { await h.host.stop(); }
});

test('a press the helper refuses because the window or the control changed was not made; typing it cut short may be half done', async () => {
  for (const [code, params, dispatched] of [['target_changed', PRESS, false], ['element_gone', PRESS, false], ['action_refused', PRESS, undefined],
    ['target_changed', { action: 'insert_text', text: 'ab' }, undefined]] as const) {
    const h = await setup({ helper: { 'control.act': err(code) } });
    try {
      const refused = (await h.ask('desktop_act', { snapshot_id: await h.observe(), ...params })).error;
      assert.deepEqual([h.sent('control.act').length, refused?.dispatched], [1, dispatched], code);
    } finally { await h.host.stop(); }
  }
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
  } finally { await h.host.stop(); }
});

for (const way of ['desktop_cancel', 'desktop_release']) {
  test(`${way} while an act still checks its window: the act sends nothing`, async () => {
    let release: () => void = () => {};
    const h = await setup();
    try {
      const id = await h.observe(), listed = h.helper['windows.list'] as (p: Record<string, unknown>) => FakeAnswer;
      h.helper['windows.list'] = (p) => new Promise((resolve) => { release = () => resolve(listed(p)); });
      const before = h.sent('windows.list').length;
      const acting = h.ask('desktop_act', { snapshot_id: id, ...PRESS });
      assert.ok(await until(1, () => h.sent('windows.list').length > before));
      void h.ask(way);
      h.helper['windows.list'] = listed;
      release();
      assert.equal((await acting).error?.code, 'stopped');
      assert.deepEqual(h.sent('control.act'), []);
      const next = await h.ask('desktop_observe', TARGET);
      assert.equal(next.error, undefined, 'only a Stop refuses what the session asks next');
    } finally {
      release();
      await h.host.stop();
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
  } finally { await h.host.stop(); }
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
  } finally { await h.host.stop(); }
});

test('an input that waited behind a slow read never reaches the helper that came after', async () => {
  const held = Promise.withResolvers<FakeAnswer>();
  const h = await setup({ helper: { 'control.observe': () => held.promise } });
  try {
    void h.ask('desktop_observe', TARGET);
    void h.ask('desktop_input', { step: { kind: 'click', x: 10, y: 10 } }, { session_id: 's2' });
    await settle(20);
    h.host.helper(false);
    h.host.helper(true);
    held.resolve(err('helper_exited'));
    await settle(60);
    assert.deepEqual(h.sent('control.input'), []);
  } finally { await h.host.stop(); }
});

test('an old token file goes once this helper listens, and stays while another one does', async () => {
  for (const listens of [true, false]) {
    const h = await setup();
    try {
      const token = `${h.endpoint.slice(0, -5)}.token`;
      writeFileSync(token, 'old');
      if (!listens) h.helper['control.listen'] = err('already_running');
      h.host.helper(true);
      await h.advance(0);
      assert.equal(existsSync(token), !listens);
      assert.deepEqual(h.sent('control.listen').at(-1)?.[1], { endpoint: h.endpoint });
    } finally { await h.host.stop(); }
  }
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
  } finally { await h.host.stop(); }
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
  } finally { await h.host.stop(); }
});

test('an act ends every look of its session and every session\'s look at that window, not another session\'s at another window', async () => {
  const h = await setup(), notes = { pid: 800, window_id: 77 }, guide = { session_id: 'guide' };
  const code = async (snapshot_id: string, extra = {}) => (await h.ask('desktop_act', { snapshot_id, ...PRESS }, extra)).error?.code;
  try {
    const mine = await h.observe(notes), id = await h.observe(), theirs = await h.observe(TARGET, guide), elsewhere = await h.observe(notes, guide);
    assert.equal(await code(id), undefined);
    assert.deepEqual([await code(mine), await code(theirs, guide), await code(elsewhere, guide)], ['stale_snapshot', 'stale_snapshot', undefined]);
  } finally { await h.host.stop(); }
});

test('agentd gone: its writer and sessions end, the input watch stops, and the next agentd\'s session acts', async () => {
  const h = await setup({ helper: { 'control.input': INPUT } }), other = { session_id: 'second' };
  try {
    const snapshot_id = await h.observe();
    h.state.panel = true;
    const refused = await h.ask('desktop_act', { snapshot_id, action: 'click', x: 10, y: 10 });
    assert.deepEqual([refused.error?.code, refused.error?.dispatched], ['user_typing', false]);
    h.host.agentd(false);
    await settle();
    h.host.agentd(true);
    assert.equal(h.host.computerUse.active, false, 'a refused click left computer use active after restart');
    h.state.panel = false;
    assert.ok((await h.ask('desktop_input', { step: CLICK })).result);
    h.host.agentd(false);
    await settle(40);
    assert.deepEqual(h.sent('input.watch').at(-1)![1], { enabled: false });
    h.host.agentd(true);
    const r = await h.ask('desktop_act', { snapshot_id: await h.observe(TARGET, other), ...PRESS }, other);
    assert.ok(r.result?.action_id, JSON.stringify(r));
    assert.equal(h.sent('control.act').length, 1);
  } finally { await h.host.stop(); }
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
  await t.host.stop();
});
