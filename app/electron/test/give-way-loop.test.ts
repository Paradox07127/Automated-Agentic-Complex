import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY, helperY } from '../src/common/attention.ts';
import type { KeepClearRect } from '../src/common/keepclear.ts';
import { attentionSample as sample, err, type FakeAnswer, ok } from './fake-helper.ts';
import { GiveWay } from '../src/main/give-way/loop.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { settle } from './wait.ts';

const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

const FIELD = { pid: 702, role: 'AXTextField', subrole: null, frame: r(100, 100, 300, 24), caret: null, editable: true };

function setup(y = appKitY) {
  const requests: string[] = [], keepClear: KeepClearRect[][] = [], hides: [boolean, string][] = [];
  let hidden = false, paused = false, collaborating = false;
  const answers: Record<string, FakeAnswer> = {
    'workspace.watch': ok({ watching: true }), 'ax.focused': ok({ focus: FIELD }),
    'ax.dialog_buttons': ok({ buttons: [r(500, 400, 80, 24)] }), 'ax.overlays': ok({ banners: [], ime: [] }),
  };
  const request = async (op: string): Promise<FakeAnswer> => {
    requests.push(op);
    return answers[op]!;
  };
  const giveWay = new GiveWay({ helper: { request }, workspace: new WorkspaceWatch({ request }), ownPids: () => [4000], reflex: () => null,
    keepClear: (rects) => keepClear.push(rects), hideOnScreenCapture: () => true, avatarHidden: () => hidden, collaborating: () => collaborating, systemPaused: () => paused,
    setHidden: (on, reason) => { hides.push([on, reason]); hidden = on; }, log() {}, helperY: y, mainHeight: () => 900, unitAt: () => 1 });
  return { giveWay, requests, answers, keepClear, hides, hide: () => { hidden = true; }, pause: () => { paused = true; }, collaborate: (on: boolean) => { collaborating = on; },
    /** The field and the button as the first sample feeds them. */
    async start() {
      giveWay.helper(true);
      await settle(20);
      giveWay.sampled(sample(), true);
      await settle(20);
    } };
}

test('helper rects land in the placement space on macOS and keep their y in C3 (physical pixels, y down) on Windows', async () => {
  for (const [y, tops] of [[appKitY, [776, 476]], [helperY, [100, 400]]] as const) {
    const t = setup(y);
    await t.start();
    assert.deepEqual(t.keepClear.at(-1)!.map((k) => k.frame), [{ x: 100, y: tops[0], w: 300, h: 24 }, { x: 500, y: tops[1], w: 80, h: 24 }]);
    t.giveWay.stop();
  }
});

test('capture and suspension clear targets without a fresh accessibility read', async () => {
  for (const reason of ['locked', 'asleep', 'screenCaptured']) {
    const t = setup();
    await t.start();
    t.requests.length = 0;
    t.giveWay.sampled(sample({ [reason]: true }), true);
    await settle(20);
    assert.deepEqual(t.requests, [], reason);
    assert.deepEqual(t.keepClear.at(-1), [], reason);
  }
});

test('a fullscreen front app hides nothing; a screen capture hides her and its end shows her', () => {
  const t = setup();
  t.giveWay.sampled(sample({ fullscreen: true }), true);
  assert.deepEqual(t.hides, []);
  t.giveWay.sampled(sample({ fullscreen: true, screenCaptured: true }), true);
  assert.deepEqual(t.hides, [[true, 'capture']]);
  t.giveWay.sampled(sample({ screenCaptured: true }), true);
  t.giveWay.sampled(sample({ screenCaptured: false }), true);
  assert.deepEqual(t.hides, [[true, 'capture'], [false, 'capture_end']]);
});

test('a call does not end a collaboration by hiding her: she goes once it is over', () => {
  const t = setup();
  t.collaborate(true);
  t.giveWay.sampled(sample({ callApp: true }), true);
  assert.deepEqual(t.hides, []);
  t.collaborate(false);
  t.giveWay.sampled(sample({ callApp: true }), true);
  assert.deepEqual(t.hides, [[true, 'capture']]);
});

test('while she is hidden or the system is paused, no focus and no dialog of another app is read', async () => {
  for (const away of ['hide', 'pause'] as const) {
    const t = setup();
    await t.start();
    t.requests.length = 0;
    t[away]();
    t.giveWay.sampled(sample(), true);
    await settle(20);
    assert.deepEqual(t.requests, [], away);
  }
});

test('an app that does not answer for its focus is asked ever less often, and at once when its focus or the app in front changes', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now * 1000);
  const s = setup(), app = (pid: number) => sample({ front: { app: 'App', bundleId: 'app', pid, windowId: 1, title: null, urlHost: null } });
  const asked = () => s.requests.splice(0).filter((op) => op === 'ax.focused').length;
  const beat = async (pid: number, fresh = true) => {
    s.giveWay.sampled(app(pid), fresh);
    await settle(20);
  };
  /** A sample every 2 s until `end`; the seconds at which the app was asked. */
  const askedUntil = async (end: number, fresh: boolean) => {
    const at: number[] = [];
    for (; now < end; now += 2) {
      await beat(702, fresh);
      if (asked()) at.push(now);
    }
    return at;
  };
  s.giveWay.helper(true);
  await settle(20);
  s.answers['ax.focused'] = err('ax_timeout');
  assert.deepEqual(await askedUntil(60, true), [0, 2, 4, 8, 16, 26, 36, 46, 56]);
  assert.deepEqual(await askedUntil(90, false), [66], 'nothing new after 58 s: the read left out then is made once, when the wait is over');
  assert.deepEqual(await askedUntil(92, true), [90]);
  s.giveWay.event('ax.notification', { pid: 702, notification: 'focus', element: null });
  await beat(702);
  assert.equal(asked(), 1, 'its focus moved');
  await beat(703);
  assert.equal(asked(), 1, 'another app');
  s.answers['ax.focused'] = ok({ focus: FIELD });
  await beat(702);
  assert.equal(asked(), 1, 'back again');
  assert.equal(s.keepClear.at(-1)?.[0]?.kind, 'text_input');
  s.giveWay.stop();
});

test('a reflex rect that moves without a workspace change feeds the new keep-clear rect', async () => {
  let reflex: { kind: 'video'; rect: { x: number; y: number; w: number; h: number } } | null =
    { kind: 'video', rect: { x: 240, y: 320, w: 640, h: 360 } };
  const requests: string[] = [], keepClear: KeepClearRect[][] = [];
  const answers: Record<string, FakeAnswer> = {
    'workspace.watch': ok({ watching: true }), 'ax.focused': ok({ focus: null }), 'ax.overlays': ok({ banners: [], ime: [] }),
  };
  const request = async (op: string): Promise<FakeAnswer> => { requests.push(op); return answers[op]!; };
  const giveWay = new GiveWay({ helper: { request }, workspace: new WorkspaceWatch({ request }), ownPids: () => [4000], reflex: () => reflex,
    keepClear: (rects) => keepClear.push(rects), hideOnScreenCapture: () => true, avatarHidden: () => false, collaborating: () => false, systemPaused: () => false,
    setHidden() {}, log() {}, helperY: appKitY, mainHeight: () => 900, unitAt: () => 1 });
  giveWay.helper(true);
  await settle(20);
  giveWay.sampled(sample(), true);
  await settle(20);
  assert.equal(keepClear.at(-1)?.find((k) => k.kind === 'video')?.frame.y, 320);
  requests.length = 0;
  giveWay.sampled(sample(), false);
  await settle(20);
  assert.deepEqual(requests, [], 'unchanged reflex does not re-feed');
  reflex = { kind: 'video', rect: { x: 240, y: 420, w: 640, h: 360 } };
  giveWay.sampled(sample(), false);
  await settle(20);
  assert.equal(keepClear.at(-1)?.find((k) => k.kind === 'video')?.frame.y, 420);
  giveWay.stop();
});
