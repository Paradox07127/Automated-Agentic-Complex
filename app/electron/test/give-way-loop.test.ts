// The give-way loop (src/main/give-way/): the keep-clear feed's reads and the screen-capture
// hiding, on a fake platform helper. Nothing here reads the real system's windows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY, type AttentionSample, helperY, type ReflexState } from '../src/common/attention.ts';
import type { KeepClearRect } from '../src/common/keepclear.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import { type GiveWayPorts, startGiveWay } from '../src/main/give-way/loop.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
const err = (code: string): HelperAnswer => ({ ok: false, error: { code } });
type Answer = HelperAnswer | ((params: Record<string, unknown>) => HelperAnswer | Promise<HelperAnswer>);
const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

const SCREENS = ok({ screens: [{ display_id: 1, frame: r(0, 0, 1440, 900), visible: r(0, 25, 1440, 875), scale: 2, primary: true }] });
const FIELD = { pid: 702, role: 'AXTextField', native_role: 'AXTextField', subrole: null, frame: r(100, 100, 300, 24), caret: null, editable: true };

function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}


function setup(o: { helper?: Record<string, Answer> } = {}) {
  const requests: [string, Record<string, unknown>][] = [];
  const keepClear: KeepClearRect[][] = [];
  const hides: [boolean, string][] = [];
  const logs: string[] = [];
  const state = { hidden: false, reflex: null as ReflexState | null };
  const helper: Record<string, Answer> = {
    'screens.list': SCREENS, 'workspace.watch': (p) => ok({ watching: p.enabled }), 'ax.focused': ok({ focus: FIELD }),
    'ax.dialog_buttons': ok({ buttons: [] }), 'ax.overlays': ok({ banners: [], ime: [] }), ...o.helper,
  };
  const request = async (op: string, params: Record<string, unknown> = {}): Promise<HelperAnswer> => {
    requests.push([op, params]);
    const a = helper[op];
    if (a === undefined) return err('unsupported');
    return typeof a === 'function' ? a(params) : a;
  };
  const workspace = new WorkspaceWatch({ request });
  const ports: GiveWayPorts = {
    helper: { request },
    workspace,
    ownPids: () => [4000, 4001],
    reflex: () => state.reflex,
    keepClear: (rects) => keepClear.push(rects),
    hideOnScreenCapture: () => true,
    avatarHidden: () => state.hidden,
    setHidden: (hidden, reason) => { hides.push([hidden, reason]); state.hidden = hidden; },
    log: (line) => logs.push(line),
    helperY: appKitY,
    unitAt: () => 1,
  };
  const giveWay = startGiveWay(ports);
  return {
    giveWay, ports, helper, requests, keepClear, hides, logs, state, workspace,
    ops: () => requests.map(([op]) => op),
    /** An attention sample with a fresh workspace, which feeds. */
    async feed() { giveWay.sampled(sample({})); await settle(20); },
    async start() { giveWay.helper(true); await settle(20); },
  };
}

test('nothing is read before the helper says hello; then the screens and the workspace watch, and the targets at a sample', async () => {
  const t = setup();
  await t.feed();
  assert.deepEqual(t.ops(), []);
  await t.start();
  assert.deepEqual(t.ops().sort(), ['screens.list', 'workspace.watch']);
  assert.deepEqual(t.requests.find(([op]) => op === 'workspace.watch')![1], { enabled: true });
  await t.feed();
  assert.equal(t.ops().includes('ax.focused'), true);
  assert.equal(t.ops().includes('windows.list'), false, 'the surface source checks for covering windows');
});

test('Windows: helper rects keep their y in C3 (physical pixels, y down)', async () => {
  const t = setup({ helper: { 'ax.dialog_buttons': ok({ buttons: [r(500, 400, 80, 24)] }) } });
  const w = startGiveWay({ ...t.ports, helperY });
  w.helper(true);
  await settle(20);
  w.sampled(sample({}));
  await settle(20);
  assert.deepEqual(t.keepClear.at(-1)!.map((k) => k.frame), [{ x: 100, y: 100, w: 300, h: 24 }, { x: 500, y: 400, w: 80, h: 24 }]);
  w.stop();
});

test('on 2 units a point at the focus (Windows at 200 %) a 1200×300 field is still a field, not a document view', async () => {
  const big = { ...FIELD, frame: r(100, 100, 1200, 300) };
  const t = setup({ helper: { 'ax.focused': ok({ focus: big }) } });
  const asked: { x: number; y: number }[] = [];
  const w = startGiveWay({ ...t.ports, unitAt: (p) => { asked.push(p); return 2; } });
  w.helper(true);
  await settle(20);
  w.sampled(sample({}));
  await settle(20);
  assert.deepEqual(t.keepClear.at(-1), [{ kind: 'text_input', frame: { x: 100, y: 500, w: 1200, h: 300 } }]);
  assert.deepEqual(asked, [{ x: 700, y: 650 }], 'the unit at the middle of the focus, in C3');
  w.stop();
});

test('each feed read asks the focus, its app\'s dialog buttons and the overlays, and hands the targets on in the placement space', async () => {
  const t = setup({ helper: {
    'ax.dialog_buttons': ok({ buttons: [r(500, 400, 80, 24)] }), 'ax.overlays': ok({ banners: [r(1000, 40, 360, 80)], ime: [] }),
  } });
  await t.start();
  t.state.reflex = { kind: 'game', rect: r(0, 0, 1440, 900) };
  await t.feed();
  assert.deepEqual(t.requests.find(([op]) => op === 'ax.focused')![1], {});
  assert.deepEqual(t.requests.find(([op]) => op === 'ax.dialog_buttons')![1], { pid: 702 });
  assert.deepEqual(t.keepClear, [[
    { kind: 'text_input', frame: { x: 100, y: 776, w: 300, h: 24 } }, { kind: 'dialog', frame: { x: 500, y: 476, w: 80, h: 24 } },
    { kind: 'banner', frame: { x: 1000, y: 780, w: 360, h: 80 } }, { kind: 'game', frame: { x: 0, y: 0, w: 1440, h: 900 } },
  ]]);
});

test('the targets go out only when they change', async () => {
  let frame = r(100, 100, 300, 24);
  const t = setup({ helper: { 'ax.focused': () => ok({ focus: { ...FIELD, frame } }) } });
  await t.start();
  await t.feed();
  await t.feed();
  assert.equal(t.keepClear.length, 1);
  frame = r(100, 200, 300, 24);
  await t.feed();
  assert.equal(t.keepClear.length, 2);
  assert.deepEqual(t.keepClear[1]![0]!.frame, { x: 100, y: 676, w: 300, h: 24 });
});

test('her own focus gives no target and no dialog read', async () => {
  const t = setup({ helper: { 'ax.focused': ok({ focus: { ...FIELD, pid: 4000 } }), 'ax.overlays': ok({ banners: [r(1000, 40, 360, 80)], ime: [] }) } });
  await t.start();
  await t.feed();
  assert.equal(t.ops().includes('ax.dialog_buttons'), false);
  assert.deepEqual(t.keepClear.map((x) => x.map((k) => k.kind)), [['banner']]);
});

test('no focused control: the dialog buttons are read from ax.focused\'s app_pid, never her own', async () => {
  const t = setup({ helper: { 'ax.focused': ok({ focus: null, app_pid: 702 }), 'ax.dialog_buttons': ok({ buttons: [r(500, 400, 80, 24)] }) } });
  await t.start();
  await t.feed();
  assert.deepEqual(t.requests.find(([op]) => op === 'ax.dialog_buttons')?.[1], { pid: 702 });
  assert.deepEqual(t.keepClear, [[{ kind: 'dialog', frame: { x: 500, y: 476, w: 80, h: 24 } }]]);
  for (const appPid of [4001, null]) {
    const own = setup({ helper: { 'ax.focused': ok({ focus: null, app_pid: appPid }), 'ax.dialog_buttons': ok({ buttons: [r(500, 400, 80, 24)] }) } });
    await own.start();
    await own.feed();
    assert.equal(own.ops().includes('ax.dialog_buttons'), false, String(appPid));
  }
});

test('without app_pid (Windows) no focused control means no dialog read', async () => {
  const t = setup({ helper: { 'ax.focused': ok({ focus: null }), 'ax.dialog_buttons': ok({ buttons: [r(500, 400, 80, 24)] }) } });
  await t.start();
  await t.feed();
  assert.equal(t.ops().includes('ax.dialog_buttons'), false);
  assert.deepEqual(t.keepClear, []);
});

test('workspace.watch is asked for once; a restarted helper gets it from the supervisor, a failed one is asked again', async () => {
  const t = setup();
  await t.start();
  t.giveWay.helper(false);
  await t.start();
  assert.equal(t.ops().filter((op) => op === 'workspace.watch').length, 1);
  const failed = setup({ helper: { 'workspace.watch': err('helper_exited') } });
  await failed.start();
  failed.giveWay.helper(false);
  await failed.start();
  assert.equal(failed.ops().filter((op) => op === 'workspace.watch').length, 2);
});

test('a failed read counts as nothing there, and is logged once per error code', async () => {
  const t = setup({ helper: { 'ax.focused': err('ax_timeout'), 'ax.overlays': ok({ banners: [], ime: [r(300, 300, 200, 40)] }) } });
  await t.start();
  await t.feed();
  await t.feed();
  assert.deepEqual(t.keepClear.map((x) => x.map((k) => k.kind)), [['ime']]);
  assert.deepEqual(t.logs.filter((l) => l.includes('ax.focused')), ['GIVEWAY ax.focused failed code=ax_timeout']);
});

test('a focus timeout drops cached buttons, reports recovery and leaves independent overlays active', async () => {
  const t = setup({ helper: { 'ax.dialog_buttons': ok({ buttons: [r(100, 50, 92, 24)] }),
    'ax.overlays': ok({ banners: [], ime: [r(300, 300, 200, 40)] }) } });
  await t.start();
  await t.feed();
  t.helper['ax.focused'] = err('ax_timeout');
  await t.feed();
  await t.feed();
  assert.deepEqual(t.keepClear.at(-1)?.map((v) => v.kind), ['ime']);
  t.helper['ax.focused'] = ok({ focus: FIELD });
  t.helper['ax.dialog_buttons'] = ok({ buttons: [] });
  await t.feed();
  assert.deepEqual(t.keepClear.at(-1)?.map((v) => v.kind), ['text_input', 'ime']);
  assert.equal(t.logs.filter((line) => line.includes('ax.focused recovered after=2')).length, 1);
});

test('a failed dialog search is retried on the next sample even with the same editable field', async () => {
  const t = setup({ helper: { 'ax.dialog_buttons': err('ax_timeout') } });
  await t.start();
  await t.feed();
  t.helper['ax.dialog_buttons'] = ok({ buttons: [r(100, 50, 92, 24)] });
  await t.feed();
  assert.deepEqual(t.keepClear.at(-1)?.map((v) => v.kind), ['text_input', 'dialog']);
  await t.feed();
  assert.equal(t.ops().filter((op) => op === 'ax.dialog_buttons').length, 2);
});

test('responses from the old helper or foreground window cannot start a dialog read', async () => {
  for (const change of ['restart', 'front_app', 'space', 'geometry', 'hide', 'pause']) {
    const slow = later<HelperAnswer>();
    const t = setup({ helper: { 'ax.focused': () => slow.promise } });
    let paused = false;
    t.ports.systemPaused = () => paused;
    await t.start();
    await t.feed();
    if (change === 'restart') { t.giveWay.helper(false); await t.start(); }
    else if (change === 'hide') { t.state.hidden = true; t.giveWay.userSetHidden(); }
    else if (change === 'pause') paused = true;
    else t.workspace.event('workspace.changed', { reason: change, front_pid: 703 });
    slow.resolve(ok({ focus: FIELD }));
    await settle(20);
    assert.equal(t.ops().includes('ax.dialog_buttons'), false, change);
    assert.deepEqual(t.keepClear, [], change);
    t.state.hidden = false;
    paused = false;
    t.helper['ax.focused'] = ok({ focus: { ...FIELD, pid: 703 } });
    await t.feed();
    assert.deepEqual(t.requests.find(([op]) => op === 'ax.dialog_buttons')?.[1], { pid: 703 });
  }
});

test('a late dialog answer cannot poison the next read at the same coordinates', async () => {
  const slow = later<HelperAnswer>();
  const t = setup({ helper: { 'ax.dialog_buttons': () => slow.promise } });
  await t.start();
  await t.feed();
  t.workspace.event('workspace.changed', { reason: 'space', front_pid: FIELD.pid });
  slow.resolve(ok({ buttons: [r(200, 50, 80, 22)] }));
  await settle(20);
  assert.equal(t.keepClear.length, 0);
  t.helper['ax.dialog_buttons'] = ok({ buttons: [] });
  await t.feed();
  assert.deepEqual(t.keepClear.at(-1)?.map((v) => v.kind), ['text_input']);
});

test('a foreground change removes old focus geometry without dropping independent banners', async () => {
  const t = setup({ helper: { 'ax.focused': ok({ focus: { ...FIELD, caret: r(108, 104, 1, 16) } }),
    'ax.overlays': ok({ banners: [r(1000, 40, 360, 80)], ime: [] }),
    'ax.dialog_buttons': ok({ buttons: [r(500, 400, 80, 24)] }) } });
  await t.start();
  await t.feed();
  assert.deepEqual(t.keepClear.at(-1)?.map((v) => v.kind), ['text_input', 'caret', 'dialog', 'banner']);
  t.workspace.event('workspace.changed', { reason: 'front_app', front_pid: 802 });
  assert.deepEqual(t.keepClear.at(-1)?.map((v) => v.kind), ['banner']);
});

test('a delayed display response cannot overwrite new screen coordinates', async () => {
  const slow = later<HelperAnswer>();
  const t = setup({ helper: { 'screens.list': () => slow.promise } });
  await t.start();
  t.helper['screens.list'] = ok({ screens: [{ primary: true, frame: r(0, 0, 1600, 1000) }] });
  t.workspace.event('workspace.changed', { reason: 'screens' });
  await settle(20);
  slow.resolve(SCREENS);
  await settle(20);
  await t.feed();
  assert.equal(t.keepClear.at(-1)?.[0]?.frame.y, 876);
});

test('capture and suspension clear targets without a fresh accessibility read', async () => {
  for (const reason of ['locked', 'asleep', 'screenCaptured']) {
    const t = setup();
    await t.start();
    await t.feed();
    t.requests.length = 0;
    t.giveWay.sampled(sample({ [reason]: true }));
    await settle(20);
    assert.deepEqual(t.ops(), [], reason);
    assert.deepEqual(t.keepClear.at(-1), [], reason);
  }
});

test('samples during a read in flight start one more read after it, not one each', async () => {
  const slow = later<HelperAnswer>();
  const t = setup({ helper: { 'ax.focused': () => slow.promise } });
  await t.start();
  await t.feed();
  await t.feed();
  await t.feed();
  assert.equal(t.ops().filter((op) => op === 'ax.focused').length, 1);
  slow.resolve(ok({ focus: null }));
  await settle(20);
  assert.equal(t.ops().filter((op) => op === 'ax.focused').length, 2);
});

test('the main display height comes from screens.list, read again when the displays change', async () => {
  let height = 900;
  const t = setup({ helper: { 'screens.list': () => ok({ screens: [{ display_id: 1, frame: r(0, 0, 1440, height), visible: r(0, 0, 1, 1), scale: 2, primary: true }] }) } });
  await t.start();
  await t.feed();
  height = 1000;
  t.workspace.event('workspace.changed', { reason: 'screens', front_pid: 702 });
  await settle(20);
  await t.feed();
  assert.deepEqual(t.keepClear.map((x) => x[0]?.frame.y), [776, undefined, 876]);
});

test('the helper going away stops the reads and clears the targets', async () => {
  const t = setup();
  await t.start();
  await t.feed();
  t.giveWay.helper(false);
  assert.deepEqual(t.keepClear.at(-1), []);
  t.requests.length = 0;
  await t.feed();
  assert.deepEqual(t.ops(), []);
});

// ---- Screen capture

function sample(over: Partial<AttentionSample>): AttentionSample {
  return {
    ts: 0, front: { app: 'X', bundleId: 'x', pid: 702, windowId: 1, title: null, urlHost: null }, frontIncognito: false, mouse: null,
    idleSeconds: 0, locked: false, asleep: false, focusRole: null, secureInput: false, fullscreen: false, cameraActive: false, micActive: false,
    userSpeaking: null, focusWindow: null, input: null, frontAudioOut: null, frontVideo: null, frontGpu: null,
    screenCaptured: false, edge: null, frontBounds: null, ...over,
  };
}

test('a fullscreen front app hides nothing; each attention sample may hide her for a screen capture and show her after it', async () => {
  const t = setup();
  t.giveWay.sampled(sample({ fullscreen: true }));
  assert.deepEqual(t.hides, []);
  t.giveWay.sampled(sample({ fullscreen: true, screenCaptured: true }));
  assert.deepEqual(t.hides, [[true, 'fullscreen']]);
  assert.equal(t.giveWay.fullscreenHidden, true);
  t.giveWay.sampled(sample({ screenCaptured: true }));
  t.giveWay.sampled(sample({ screenCaptured: false }));
  assert.deepEqual(t.hides, [[true, 'fullscreen'], [false, 'fullscreen_exit']]);
  assert.deepEqual(t.logs, ['FULLSCREEN hide captured=true', 'FULLSCREEN show']);
});
