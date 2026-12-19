// The surface source, the give-way loop and the activity and timeline recorders wired as index.ts wires them
// (src/main/attention/watchers.ts), on a fake platform helper, a fake renderer link, a fake agentd and fake timers. Nothing
// here reads the real system's windows.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { AttentionSample } from '../src/common/attention.ts';
import type { Box } from '../src/common/c3.ts';
import { DEFAULT_PLUGINS, shellPlan, type Subsystem } from '../src/common/plugins.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { NO_ANSWER, type UserAnswer } from '../src/main/attention/sampler.ts';
import { type RecorderOptions, shellRecorders, shellWatchers, surfaceLinkOptions, type WatcherOptions }
  from '../src/main/attention/watchers.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { helperYFor } from '../src/main/platform/index.ts';
import { placementSpace } from '../src/main/platform/screens.ts';
import type { LinkEvent } from '../src/main/renderer/link.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

/** TextEdit in front with a 300×24 field focused, one 1440×900 display. */
const HELPER: Record<string, HelperAnswer> = {
  'workspace.watch': ok({ watching: true }),
  'screens.list': ok({ screens: [{ display_id: 1, frame: r(0, 0, 1440, 900), visible: r(0, 25, 1440, 875), scale: 2, primary: true }] }),
  'windows.list': ok({ windows: [{ window_id: 640, pid: 702, layer: 0, alpha: 1, bounds: r(200, 120, 900, 600) }] }),
  'ax.focused': ok({ focus: { pid: 702, role: 'AXTextField', native_role: 'AXTextField', subrole: null, frame: r(100, 100, 300, 24), caret: null, editable: true } }),
  'ax.dialog_buttons': ok({ buttons: [] }),
  'ax.overlays': ok({ banners: [], ime: [] }),
  'attention.sample': ok({ front: { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit' } }),
  'ax.watch': ok({ watching: true }),
};

function sample(over: Partial<AttentionSample> = {}): AttentionSample {
  return {
    ts: 0, front: { app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: null, urlHost: null }, frontIncognito: false,
    mouse: null, idleSeconds: 0, locked: false, asleep: false, focusRole: null, secureInput: false, fullscreen: false, cameraActive: false,
    micActive: false, userSpeaking: null, focusWindow: null, input: null, frontAudioOut: null, frontVideo: null, frontGpu: null,
    screenCaptured: false, edge: null, frontBounds: null, ...over,
  };
}

/** agentd's state dir with a deny-mode blacklist.json of no rules: every window but ours is read. */
const OPEN_STATE = mkdtempSync(join(tmpdir(), 'watchers-open-'));
writeFileSync(join(OPEN_STATE, 'blacklist.json'), JSON.stringify({ mode: 'deny' }));
after(() => rmSync(OPEN_STATE, { recursive: true, force: true }));

/** shellPlan with screen awareness on: the recorders run. */
const AWARE = shellPlan({ ...DEFAULT_PLUGINS, screen_awareness: true });

function setup(o: { argv?: string[]; saved?: Record<string, unknown> | null; platform?: 'mac' | 'windows'; frontFullscreen?: boolean;
  helper?: Record<string, HelperAnswer>; plan?: ReadonlySet<Subsystem>;
  user?: Partial<UserAnswer> | null; unitAt?: (p: { x: number; y: number }) => number } = {}) {
  let clock = 0;
  /** The sampler's last `/user/coarse` answer; null before agentd's first. */
  let user: UserAnswer | null = o.user === null ? null : { ...NO_ANSWER, ...o.user };
  const answers = { ...HELPER, ...o.helper };
  let cursor = { x: 0, y: 0 };
  let lastCursorHit = false;
  const timers = new Set<{ ms: number; fn: () => void; at: number }>();
  const requests: [string, Record<string, unknown>][] = [];
  const posts: [string, string, unknown][] = [];
  const sent: { type: string; body: unknown }[] = [];
  const hides: [boolean, string][] = [];
  const listeners = new Set<(e: LinkEvent) => void>();
  let capabilities: string[] = [];
  let hidden = false;
  let systemPaused = false;
  let cursorReads = 0;
  const helper = { request: async (op: string, params: Record<string, unknown> = {}): Promise<HelperAnswer> => {
    requests.push([op, params]);
    return answers[op] ?? { ok: false, error: { code: 'unsupported' } };
  } };
  const workspace = new WorkspaceWatch(helper);
  const options: WatcherOptions & RecorderOptions = {
    argv: o.argv ?? [], platform: o.platform ?? 'mac', helper, workspace,
    link: {
      hello: { pid: 4100 }, get capabilities() { return capabilities; }, get hidden() { return hidden; }, get lastCursorHit() { return lastCursorHit; },
      on: (l) => { listeners.add(l); return () => listeners.delete(l); },
      sendSurfaces: (seq, windows) => { sent.push({ type: 'surfaces', body: { seq, windows } }); return true; },
      sendSurface: (s) => { sent.push({ type: 'surface', body: s }); return true; },
      sendCovered: (w) => { sent.push({ type: 'covered', body: w }); return true; },
      sendPassThrough: (rects: Box[]) => { sent.push({ type: 'pass_through', body: rects }); return true; },
      setHitExclusions: () => true,
      cursorMoved: () => {},
    },
    agentd: { request: async (method, path, json) => { posts.push([method, path, json]); return { status: 202, body: Buffer.alloc(0) }; } },
    axWatch: new AxWatchMux(helper), blacklist: new BlacklistFile(join(OPEN_STATE, 'blacklist.json')),
    saved: () => (o.saved === undefined ? {} : o.saved),
    plan: () => o.plan ?? AWARE,
    cursor: () => { cursorReads += 1; return cursor; },
    unitAt: o.unitAt ?? (() => 1),
    ownPids: () => [77],
    attention: () => ({ reflex: null, systemPaused, frontFullscreen: o.frontFullscreen ?? false, user: user ?? NO_ANSWER,
      reading: user !== null && !user.paused }),
    keyIdle: () => 60,
    avatarHidden: () => hidden,
    setHidden: (h, reason) => { hides.push([h, reason]); hidden = h; },
    log: () => {}, linkLog: () => {},
    clock: {
      now: () => clock,
      every: (ms, fn) => { const t = { ms, fn, at: clock }; timers.add(t); return () => { timers.delete(t); }; },
    },
  };
  const watchers = shellWatchers(options), recorders = shellRecorders(options);
  /** Runs each timer as many times as `ms` lets it. */
  const step = async (ms: number) => {
    const end = clock + ms;
    for (;;) {
      const due = [...timers].filter((t) => t.at + t.ms <= end).sort((a, b) => a.at + a.ms - (b.at + b.ms))[0];
      if (!due) break;
      clock = due.at + due.ms;
      due.at = clock;
      due.fn();
      await settle(20);
    }
    clock = end;
    await settle(20);
  };
  const hello = (caps = ['surfaces', 'opacity', 'layering', 'pass_through', 'keep_clear']) => {
    capabilities = caps;
    for (const l of listeners) l({ kind: 'hello', hello: { v: 1, type: 'hello', role: 'avatar', pid: 4100, protocol: 1, capabilities: caps } as never });
  };
  const message = (m: Record<string, unknown>) => { for (const l of listeners) l({ kind: 'message', message: { v: 1, ...m } as never }); };
  const lost = () => { for (const l of listeners) l({ kind: 'lost' } as never); };
  return { watchers, recorders, workspace, requests, posts, sent, hides, step, hello, message, lost, timers, ops: () => requests.map(([op]) => op), answers,
    point: (p: { x: number; y: number }) => { cursor = p; }, cursorHit: (hit: boolean) => { lastCursorHit = hit; },
    cursorReads: () => cursorReads, resetCursorReads: () => { cursorReads = 0; },
    setHidden: (h: boolean) => { hidden = h; }, setSystemPaused: (p: boolean) => { systemPaused = p; },
    answer: (over: Partial<UserAnswer>) => { user = { ...NO_ANSWER, ...over }; } };
}

test('the helper up: the surfaces send their first snapshot, give-way its first screen targets, and the recorder watches the front app', async () => {
  const t = setup();
  const w = t.watchers!, rec = t.recorders!;
  w.helper(true);
  rec.helper(true);
  t.hello();
  rec.agentd(true);
  await t.step(20);
  w.sampled(sample());
  await t.step(600);
  assert.deepEqual(t.sent.filter((m) => m.type === 'surfaces').map((m) => (m.body as { seq: number }).seq), [0]);
  const mac = placementSpace({ getAllDisplays: () => [], getPrimaryDisplay: () => ({ bounds: { height: 900 } }) as never }, 'mac');
  assert.deepEqual(w.keepClear((x) => mac.rectFromC3(x)), [{ kind: 'text_input', frame: { x: 100, y: 776, w: 300, h: 24 } }]);
  assert.deepEqual(t.requests.find(([op]) => op === 'ax.watch')?.[1],
    { watch_id: 'shared', pid: 702, notifications: ['focus', 'selection', 'title', 'value', 'window'] });
  w.stop();
  rec.stop();
  assert.equal(t.timers.size, 0, 'nothing runs after stop');
});

test('without screen awareness the surfaces and give-way still start, and the recorders do not while agentd runs', async () => {
  const t = setup({ plan: shellPlan(DEFAULT_PLUGINS) });
  t.watchers!.helper(true);
  t.recorders!.helper(true);
  t.hello();
  t.recorders!.agentd(true);
  await t.step(20);
  t.watchers!.sampled(sample());
  await t.step(600);
  assert.deepEqual(t.sent.filter((m) => m.type === 'surfaces').map((m) => (m.body as { seq: number }).seq), [0]);
  assert.ok(t.ops().includes('ax.focused'), 'give-way reads the focused field');
  assert.ok(!t.ops().includes('ax.watch'));
  assert.deepEqual(t.posts, []);
  t.watchers!.stop();
  t.recorders!.stop();
});

test('--no-attention starts none of them, and the link lists no surfaces or pass_through', () => {
  const t = setup({ argv: ['--no-attention'] });
  assert.equal(t.watchers, null);
  assert.equal(t.recorders, null);
  assert.equal(t.timers.size, 0);
  const track = () => {};
  assert.deepEqual(surfaceLinkOptions(['--no-attention'], track), {});
  assert.deepEqual(surfaceLinkOptions([], track), { onSurfaceTrack: track, offers: ['pass_through'] });
});

test('screen awareness off leaves the recorders off while agentd runs; agentd stopping stops them', async () => {
  const t = setup({ plan: shellPlan(DEFAULT_PLUGINS) });
  t.recorders!.helper(true);
  t.recorders!.agentd(true);
  await t.step(1000);
  assert.ok(!t.ops().includes('ax.watch'));
  assert.ok(!t.ops().includes('attention.sample'));
  t.recorders!.stop();
  const on = setup();
  on.recorders!.helper(true);
  on.recorders!.agentd(true);
  await on.step(100);
  on.recorders!.agentd(false);
  await on.step(100);
  assert.deepEqual(on.requests.filter(([op]) => op === 'ax.watch').at(-1)?.[1], { watch_id: 'shared', pid: null, notifications: [] },
    'agentd stopping stops the recorder');
});

test('the sampler\'s paused answer stops both recorders at their next tick, and its end starts them again', async () => {
  const t = setup({ saved: { share_actions: true } });
  t.recorders!.helper(true);
  t.recorders!.agentd(true);
  await t.step(600);
  const last = (op: string) => t.requests.filter(([name]) => name === op).at(-1)?.[1];
  assert.deepEqual([last('ax.watch')?.pid, last('input.actions')], [702, { enabled: true }]);
  t.answer({ paused: true });
  await t.step(600);
  assert.deepEqual([last('ax.watch')?.pid, last('input.actions')], [null, { enabled: false }]);
  t.answer({ paused: false });
  await t.step(600);
  assert.deepEqual([last('ax.watch')?.pid, last('input.actions')], [702, { enabled: true }]);
  t.recorders!.stop();
});

test('before agentd first answers neither recorder watches or turns actions on; its answer that intake is on starts them', async () => {
  const t = setup({ saved: { share_actions: true }, user: null });
  t.recorders!.helper(true);
  t.recorders!.agentd(true);
  await t.step(600);
  assert.deepEqual(t.requests.filter(([op, p]) => (op === 'ax.watch' && p.pid !== null) || (op === 'input.actions' && p.enabled === true)), []);
  t.answer({ paused: false });
  await t.step(600);
  const last = (op: string) => t.requests.filter(([name]) => name === op).at(-1)?.[1];
  assert.deepEqual([last('ax.watch')?.pid, last('input.actions')], [702, { enabled: true }]);
  t.recorders!.stop();
});

test('a fullscreen front app hides nothing, a capture on macOS hides her; the front fullscreen is the sampler\'s', () => {
  const t = setup({ frontFullscreen: true });
  const w = t.watchers!;
  assert.equal(w.frontFullscreen, true);
  w.sampled(sample({ fullscreen: true }));
  assert.deepEqual(t.hides, [], 'she gives way instead');
  const captured = setup();
  captured.watchers!.sampled(sample({ screenCaptured: true }));
  assert.deepEqual(captured.hides, [[true, 'fullscreen']]);
  assert.equal(captured.watchers!.fullscreenHidden, true);
  captured.watchers!.userSetHidden();
  assert.equal(captured.watchers!.fullscreenHidden, false);
  assert.equal(setup().watchers!.frontFullscreen, false);
  // Windows: efw keeps her out of captures itself, so a capture hides nothing here.
  const win = setup({ platform: 'windows', saved: { hide_on_screen_capture: true } });
  win.watchers!.sampled(sample({ screenCaptured: true }));
  assert.deepEqual(win.hides, []);
  const off = setup({ saved: { hide_on_screen_capture: false } });
  off.watchers!.sampled(sample({ screenCaptured: true }));
  assert.deepEqual(off.hides, []);
});

test('the helper\'s coordinates: macOS flips into AppKit points; Windows keeps its pixels, which the placement space negates', async () => {
  assert.equal(helperYFor('mac')(100, 24, 900), 776);
  assert.equal(helperYFor('windows')(100, 24, 900), 100);
  const t = setup({ platform: 'windows' });
  t.watchers!.helper(true);
  await t.step(20);
  t.watchers!.sampled(sample());
  await t.step(500);
  const screen = { getAllDisplays: () => [], getPrimaryDisplay: () => ({}) as never };
  const space = placementSpace(screen, 'windows');
  assert.deepEqual(t.watchers!.keepClear((x) => space.rectFromC3(x)), [{ kind: 'text_input', frame: { x: 100, y: -124, w: 300, h: 24 } }]);
  t.watchers!.stop();
});

/** Her body's capsule in global points: the bounds (620, 120, 160, 360), centre (700, 300). */
const BODY = { type: 'hit_capsules', space: 'global', capsules: [{ a: [700, 200], b: [700, 400], r: 80 }] };

const COVERED = [{ type: 'window_frame', frame: { x: 600, y: 100, w: 300, h: 600 } }, BODY];
const press = (t: ReturnType<typeof setup>) => t.watchers!.event('input.activity', { kind: 'mouse_down' });

test('the helper up asks for input.watch, whose mouse downs reach onMouseDown with the pointer', async () => {
  const t = setup();
  const w = t.watchers!;
  w.helper(true);
  await t.step(20);
  assert.deepEqual(t.requests.filter(([op]) => op === 'input.watch'), [['input.watch', { enabled: true }]]);
  const seen: unknown[] = [];
  const off = w.onMouseDown((at) => seen.push(at));
  t.point({ x: 300, y: 400 });
  press(t);
  w.event('input.activity', { kind: 'key' });
  off();
  press(t);
  assert.deepEqual(seen, [{ x: 300, y: 400 }]);
  w.stop();
});

test('covered past 1.2 s she is not hidden: agentd\'s `covered` makes her give way', async () => {
  const t = setup();
  const w = t.watchers!;
  w.helper(true);
  t.hello();
  w.sampled(sample());
  for (const m of COVERED) t.message(m);
  await t.step(3000);
  w.sampled(sample());
  assert.deepEqual(t.hides, []);
  w.stop();
});

const release = (t: ReturnType<typeof setup>) => t.watchers!.event('input.activity', { kind: 'mouse_up' });

test('buttonsDown (HostLink.buttonsDown): from a press to its release once the helper sends releases, else a press until the next tick', async () => {
  const t = setup();
  const w = t.watchers!;
  w.helper(true);
  t.hello();
  await t.step(20);
  press(t);
  assert.equal(w.buttonsDown, true);
  await t.step(20);
  assert.equal(w.buttonsDown, false, 'no `mouse_up` from this helper yet: the press lasts until the tick');
  release(t);
  press(t);
  await t.step(1000);
  assert.equal(w.buttonsDown, true);
  release(t);
  assert.equal(w.buttonsDown, false);
  press(t);
  await t.step(20);
  w.helper(false);
  assert.equal(w.buttonsDown, false, 'the helper went');
  w.stop();
});

test('keep_clear sources: 3 presses near her in one 50 pt cell are `near_clicks`; presses after a hit are not', async () => {
  const t = setup();
  const w = t.watchers!;
  w.helper(true);
  t.hello();
  for (const m of COVERED) t.message(m);
  await t.step(20);
  const near = () => w.keepClear((x) => x).filter((k) => k.kind === 'near_clicks');
  t.point({ x: 510, y: 210 });
  press(t);
  press(t);
  assert.deepEqual(near(), []);
  t.cursorHit(true);
  press(t);
  assert.deepEqual(near(), [], 'the last cursor hit her');
  t.cursorHit(false);
  t.point({ x: 400, y: 210 });
  press(t);
  assert.deepEqual(near(), [], 'more than 120 pt off her');
  t.point({ x: 520, y: 240 });
  press(t);
  assert.deepEqual(near(), [{ kind: 'near_clicks', frame: { x: 500, y: 200, w: 50, h: 50 } }]);
  // CursorKinematics.click looks at the capsule hit at the press, not the last cursor's.
  assert.equal(w.nearClicks10s(), 4, 'near_clicks_10s counts presses off her within 120 pt');
  await t.step(10_000);
  assert.equal(w.nearClicks10s(), 0);
  w.stop();
});

test('keep_clear sources on 2 placement units a point: the near distance and the near-click cell hold their points', async () => {
  const asked: { x: number; y: number }[] = [];
  const t = setup({ unitAt: (p) => { asked.push(p); return 2; } });
  const w = t.watchers!;
  w.helper(true);
  t.hello();
  for (const m of COVERED) t.message(m);
  await t.step(20);
  // 220 off her box: past 120 pt at 1 unit a point, within it at 2.
  t.point({ x: 400, y: 210 });
  for (let i = 0; i < 3; i += 1) press(t);
  assert.equal(w.nearClicks10s(), 3);
  assert.deepEqual(w.keepClear((x) => x).filter((k) => k.kind === 'near_clicks'),
    [{ kind: 'near_clicks', frame: { x: 400, y: 200, w: 100, h: 100 } }]);
  assert.deepEqual(asked.at(-1), { x: 400, y: 210 }, 'the unit at the press');
  w.stop();
});

test('keep_clear sources: the pass-through control under the pointer is a `control` at a press, kept 10 s', async () => {
  const t = setup({ helper: { 'ax.hit_chain': ok({ chain: [{ role: 'AXButton', subrole: null, frame: r(650, 560, 40, 20) }] }) } });
  const w = t.watchers!;
  w.helper(true);
  t.hello();
  t.message(COVERED[0]);
  t.message(BODY);
  t.point({ x: 660, y: 330 });
  await t.step(200);
  const controls = () => w.keepClear((x) => x).filter((k) => k.kind === 'control');
  assert.deepEqual(controls(), []);
  press(t);
  await t.step(20);
  assert.deepEqual(controls(), [{ kind: 'control', frame: { x: 650, y: 320, w: 40, h: 20 } }]);
  t.point({ x: 0, y: 0 });
  await t.step(10_100);
  assert.deepEqual(controls(), []);
  w.stop();
});

test('shellWatchers merges surfaces and control ticks into one 60 Hz timer, shares one cursor read per tick, and stops while hidden or paused', async () => {
  const t = setup({ helper: { 'ax.hit_chain': ok({ chain: [{ role: 'AXButton', subrole: null, frame: r(650, 560, 40, 20) }] }) } });
  const w = t.watchers!;
  w.helper(true);
  t.hello();
  for (const m of COVERED) t.message(m);
  t.point({ x: 660, y: 330 });
  const fastTimers = () => [...t.timers].filter((timer) => timer.ms < 100).length;
  assert.equal(fastTimers(), 1, 'surfaces and watchers share one 60 Hz timer instead of two');

  // Settle initial surface snapshot and pass-through probe so both surfaces and keep_clear controls are active.
  await t.step(200);
  t.resetCursorReads();
  await t.step(17);
  assert.equal(t.cursorReads(), 1, 'surfaces and control hover share one cursor read per tick');

  // Hiding the avatar stops the 60 Hz timer completely; unhiding restores it.
  t.setHidden(true);
  w.userSetHidden();
  assert.equal(fastTimers(), 0, '60 Hz timer stops when avatar is hidden');
  t.resetCursorReads();
  await t.step(500);
  assert.equal(t.cursorReads(), 0, 'no cursor polling while hidden');

  t.setHidden(false);
  w.userSetHidden();
  assert.equal(fastTimers(), 1, '60 Hz timer resumes when avatar is shown again');

  // System pause stops the 60 Hz timer on the next sample and resumes when unpaused.
  t.setSystemPaused(true);
  w.sampled(sample({ locked: true }));
  assert.equal(fastTimers(), 0, '60 Hz timer stops when system is paused');
  t.setSystemPaused(false);
  w.sampled(sample({ locked: false }));
  assert.equal(fastTimers(), 1, '60 Hz timer resumes after system pause');

  w.stop();
  assert.equal(t.timers.size, 0);
});
