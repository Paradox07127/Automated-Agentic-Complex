// The give-way loop (src/main/give-way/): the keep-clear feed's reads and the screen-capture
// hiding, on a fake platform helper. Nothing here reads the real system's windows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY, type AttentionSample, helperY, type ReflexState } from '../src/common/attention.ts';
import type { KeepClearRect } from '../src/common/keepclear.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import { GiveWay, type GiveWayPorts } from '../src/main/give-way/loop.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
const err = (code: string): HelperAnswer => ({ ok: false, error: { code, message: '' } });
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
    systemPaused: () => false,
    setHidden: (hidden, reason) => { hides.push([hidden, reason]); state.hidden = hidden; },
    log: (line) => logs.push(line),
    helperY: appKitY,
    unitAt: () => 1,
  };
  const giveWay = new GiveWay(ports);
  return {
    giveWay, ports, helper, requests, keepClear, hides, logs, state, workspace,
    ops: () => requests.map(([op]) => op),
    /** An attention sample with a fresh workspace, which feeds. */
    async feed() { giveWay.sampled(sample({}), true); await settle(20); },
    async start() { giveWay.helper(true); await settle(20); },
  };
}

test('Windows: helper rects keep their y in C3 (physical pixels, y down)', async () => {
  const t = setup({ helper: { 'ax.dialog_buttons': ok({ buttons: [r(500, 400, 80, 24)] }) } });
  const w = new GiveWay({ ...t.ports, helperY });
  w.helper(true);
  await settle(20);
  w.sampled(sample({}), true);
  await settle(20);
  assert.deepEqual(t.keepClear.at(-1)!.map((k) => k.frame), [{ x: 100, y: 100, w: 300, h: 24 }, { x: 500, y: 400, w: 80, h: 24 }]);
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

test('capture and suspension clear targets without a fresh accessibility read', async () => {
  for (const reason of ['locked', 'asleep', 'screenCaptured']) {
    const t = setup();
    await t.start();
    await t.feed();
    t.requests.length = 0;
    t.giveWay.sampled(sample({ [reason]: true }), true);
    await settle(20);
    assert.deepEqual(t.ops(), [], reason);
    assert.deepEqual(t.keepClear.at(-1), [], reason);
  }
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
    screenCaptured: false, screenMode: null, edge: null, frontBounds: null, ...over,
  };
}

test('a fullscreen front app hides nothing; each attention sample may hide her for a screen capture and show her after it', async () => {
  const t = setup();
  t.giveWay.sampled(sample({ fullscreen: true }), true);
  assert.deepEqual(t.hides, []);
  t.giveWay.sampled(sample({ fullscreen: true, screenCaptured: true }), true);
  assert.deepEqual(t.hides, [[true, 'fullscreen']]);
  assert.equal(t.giveWay.fullscreenHidden, true);
  t.giveWay.sampled(sample({ screenCaptured: true }), true);
  t.giveWay.sampled(sample({ screenCaptured: false }), true);
  assert.deepEqual(t.hides, [[true, 'fullscreen'], [false, 'fullscreen_exit']]);
  assert.deepEqual(t.logs, ['FULLSCREEN hide captured=true', 'FULLSCREEN show']);
});
