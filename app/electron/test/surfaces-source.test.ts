// The surface source (src/main/surfaces/): each tick's surfaces and the link's track
// handling, on a fake platform helper, a fake link and a fake clock. Nothing here reads the real system's windows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY, type AttentionSample, type HelperY, helperY } from '../src/common/attention.ts';
import type { Box } from '../src/common/c3.ts';
import type { FakeAnswer } from './fake-helper.ts';
import type { SurfaceUpdate, SurfaceWindow } from '../src/common/surfaces.ts';
import type { LinkEvent } from '../src/main/renderer/link.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { type SurfaceLink, SurfaceSource } from '../src/main/surfaces/source.ts';
import { restDecision, type WindowDecision, type WindowPose, type WindowScene } from '../src/common/window-scene.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
/** A `screen`: 1440×900 with a 25 pt menu bar. */
const SCREENS = ok({ screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 875 }, scale: 2, primary: true }] });
type W = { id: number; pid?: number; x: number; y: number; w: number; h: number; alpha?: number };
const windows = (list: W[]) => ok({ windows: list.map((w) => ({ window_id: w.id, pid: w.pid ?? 702, bounds: { x: w.x, y: w.y, width: w.w, height: w.h }, layer: 0, alpha: w.alpha ?? 1 })) });

type Sent = { type: 'surfaces'; seq: number; windows: SurfaceWindow[] } | { type: 'surface'; s: SurfaceUpdate }
  | { type: 'covered'; w: { window_id: number; generation: number; frame: Box } | null } | { type: 'pass_through'; rects: Box[] } | { type: 'window_play'; pose: WindowPose };

/** agentd's reply to a scene: a partial decision over rest, or a status. */
type Decide = (scene: WindowScene) => Partial<WindowDecision> | number;

function setup(o: { capabilities?: string[]; fail?: string; helperY?: HelperY; watch?: FakeAnswer } = {}) {
  let clock = 1000;
  let own = [77];
  let stay = false;
  let fire: (() => void) | null = null;
  let windowList: W[] = [{ id: 640, x: 200, y: 120, w: 900, h: 600 }];
  let screens = SCREENS;
  let chain: Record<string, unknown>[] = [];
  let axDenied = false;
  /** While set, each `windows.list` waits here for `release`. */
  let held: ((a: FakeAnswer) => void)[] | null = null;
  const requests: [string, Record<string, unknown>][] = [];
  const sent: Sent[] = [];
  const logs: string[] = [];
  const exclusions: { above: Box[]; passThrough: Box[] }[] = [];
  let cursorMoves = 0;
  const listeners = new Set<(e: LinkEvent) => void>();
  let capabilities: string[] = [];
  const link: SurfaceLink = {
    hello: { pid: 4100 },
    get capabilities() { return capabilities; },
    hidden: false,
    on: (l) => { listeners.add(l); return () => listeners.delete(l); },
    sendSurfaces: (seq, w) => { sent.push({ type: 'surfaces', seq, windows: w }); return true; },
    sendSurface: (s) => { sent.push({ type: 'surface', s }); return true; },
    sendCovered: (w) => { sent.push({ type: 'covered', w }); return true; },
    sendWindowPlay: (pose) => { sent.push({ type: 'window_play', pose }); return true; },
    sendPassThrough: (rects) => { sent.push({ type: 'pass_through', rects }); return true; },
    setHitExclusions: (rects) => { exclusions.push(rects); return true; },
    cursorMoved: () => { cursorMoves += 1; },
  };
  const emit = (e: LinkEvent) => { for (const l of listeners) l(e); };
  let cursor = { x: 0, y: 0 };
  let press: { x: number; y: number } | null = null;
  // A stand-in for agentd's partial-cover rule without its dwell: the front window over 15 % of her, unless she stays,
  // is held or sits on a window.
  let decide: Decide = (scene) => {
    if (scene.her === 'dragging' || scene.her === 'attached') return {};
    const f = scene.front;
    const w = f && f.fraction >= 0.15 && !stay ? scene.windows.find((x) => x.window_id === f.window_id) : undefined;
    return { covered: w ? { window_id: w.window_id, generation: w.generation, frame: w.frame } : null };
  };
  const scenes: { seq: number; scene: WindowScene | null }[] = [];
  /** While set, each scene post waits here for `answer`. */
  let posts: (() => void)[] | null = null;
  const helper = {
    request: async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
      requests.push([op, params]);
      if (op === 'screens.list') return screens;
      if (op === 'windows.list' && o.fail) return { ok: false, error: { code: o.fail, message: '' } };
      if (op === 'windows.list') return held ? new Promise<FakeAnswer>((r) => held!.push(r)) : windows(windowList);
      if (op === 'workspace.watch') return o.watch ?? ok({ watching: true });
      if (op === 'ax.hit_chain' && axDenied) return { ok: false, error: { code: 'permission_denied', message: '' } };
      if (op === 'ax.hit_chain') return ok({ pid: 702, chain });
      return { ok: false, error: { code: 'unsupported', message: '' } };
    },
  };
  const workspace = new WorkspaceWatch(helper);
  const source = new SurfaceSource({
    helper, workspace,
    link, cursor: () => cursor, ownPids: () => own,
    windowScene: async (seq, scene) => {
      scenes.push({ seq, scene });
      if (posts) await new Promise<void>((r) => posts!.push(r));
      const r = scene === null ? {} : decide(scene);
      return typeof r === 'number' ? { status: r, body: null } : { status: 200, body: { ...restDecision, ...r, seq } };
    },
    pointerDown: () => press !== null, press: () => press, systemPaused: () => false,
    helperY: o.helperY ?? appKitY,
    now: () => clock,
    every: (_ms, fn) => { fire = fn; return () => { fire = null; }; },
    log: (line) => logs.push(line),
  });
  const hello = (caps = o.capabilities ?? ['surfaces', 'opacity', 'layering', 'pass_through']) => {
    capabilities = caps;
    emit({ kind: 'hello', hello: { v: 1, type: 'hello', role: 'avatar', pid: 4100, capabilities: caps } as never });
  };
  const message = (m: Record<string, unknown>) => emit({ kind: 'message', message: { v: 1, ...m } as never });
  const step = async (ms: number) => { clock += ms; fire?.(); await settle(20); };
  const ops = () => requests.map(([op]) => op);
  /** The helper's `workspace.changed`, as index.ts hands it to the shared watch. */
  const changed = (data: Record<string, unknown>) => workspace.event('workspace.changed', data);
  return { source, changed, sent, logs, requests, ops, hello, message, step, emit, exclusions, scenes, get cursorMoves() { return cursorMoves; },
    setWindows: (l: W[]) => { windowList = l; }, setScreens: (a: FakeAnswer) => { screens = a; }, setOwnPids: (p: number[]) => { own = p; },
    /** The windows change and the next attention sample shows it, as the front window's AX geometry notification brings. */
    moved: (l: W[]) => {
      windowList = l;
      const w = l[0];
      source.sampled({ front: w ? { pid: w.pid ?? 702, windowId: w.id } : null,
        frontBounds: w ? { x: w.x, y: w.y, width: w.w, height: w.h } : null } as AttentionSample);
    }, setChain: (c: Record<string, unknown>[]) => { chain = c; }, setAxDenied: (on: boolean) => { axDenied = on; },
    setCursor: (p: { x: number; y: number }) => { cursor = p; }, clear: () => { sent.length = 0; requests.length = 0; },
    setStay: (on: boolean) => { stay = on; }, decide: (d: Decide) => { decide = d; },
    setPress: (p: { x: number; y: number } | null) => { press = p; },
    holdPosts: () => { posts = []; }, answer: async () => { posts!.shift()!(); await settle(20); },
    pose: () => sent.filter((m) => m.type === 'window_play').at(-1)?.pose,
    covered: () => sent.flatMap((m) => (m.type === 'covered' ? [m.w && m.w.window_id] : [])),
    hold: () => { held = []; }, release: async (l: W[]) => { held!.shift()!(windows(l)); await settle(20); } };
}

/** Fullscreen play with her body at global (300..400, 450..730). */
function playing(s: ReturnType<typeof setup>) {
  s.source.helper(true);
  s.hello();
  s.message({ type: 'window_frame', display_id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 } });
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [350, 500], b: [350, 680], r: 50 }] });
}

test('stay mode with a window over her posts a scene and applies agentd\'s front decision (no indefinite mask)', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setStay(true);
  s.setWindows([]);
  playing(s);
  await s.step(200);
  s.decide((scene) => ({ mask: scene.windows.map((w) => w.window_id), why: 'full_cover_wait', recheck_s: 0.1 }));
  s.moved([{ id: 641, x: 200, y: 100, w: 900, h: 700 }]);
  await s.step(200);
  await s.step(200);
  assert.deepEqual(s.pose()?.rects, [{ x: 200, y: 100, w: 900, h: 700 }]);
  const scene = s.scenes.at(-1)?.scene;
  assert.deepEqual([scene?.her, scene?.play, scene?.windows.map((w) => [w.window_id, w.generation])], ['free', true, [[641, 1]]]);
  s.decide(() => ({ mask: [], why: 'full_cover_front' }));
  await s.step(200);
  assert.deepEqual(s.pose()?.rects, []);
  assert.ok(s.logs.includes('SURFACES window_scene why=full_cover_front'));
});

test('a reply\'s mask ids follow the window\'s frame on later reads; a drag shows her at once', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.decide(() => ({ mask: [640], why: 'behind' }));
  s.setWindows([{ id: 640, x: 200, y: 100, w: 900, h: 700 }]);
  playing(s);
  await s.step(200);
  assert.deepEqual(s.pose()?.rects, [{ x: 200, y: 100, w: 900, h: 700 }]);
  const posted = s.scenes.length;
  s.moved([{ id: 640, x: 260, y: 100, w: 900, h: 700 }]);
  await s.step(100);
  assert.deepEqual(s.pose()?.rects, [{ x: 260, y: 100, w: 900, h: 700 }]);
  assert.deepEqual(s.scenes.slice(posted).map((p) => p.scene?.windows[0]?.frame.x), [260], 'one scene tells the move');
  s.message({ type: 'drag', phase: 'begin' });
  await s.step(20);
  assert.deepEqual(s.pose()?.rects, []);
  assert.equal(s.scenes.at(-1)?.scene?.her, 'dragging');
});

test('a hung scene post: without a reply for 1 s she is shown unmasked, and the next reply applies again', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.decide(() => ({ mask: [640], why: 'full_cover_wait', recheck_s: 0.1 }));
  s.setWindows([{ id: 640, x: 200, y: 100, w: 900, h: 700 }]);
  playing(s);
  await s.step(200);
  assert.equal(s.pose()?.rects.length, 1);
  s.holdPosts();
  await s.step(200);
  await s.step(600);
  assert.equal(s.pose()?.rects.length, 1, 'within 1 s the last reply stands');
  await s.step(400);
  assert.deepEqual(s.pose()?.rects, [], 'no reply for 1 s');
  await s.answer();
  assert.equal(s.pose()?.rects.length, 1);
});

test('cover and tracking share generations: a window gone for one read keeps one id/generation in both surfaces and scene', async () => {
  const s = setup();
  const window: W = { id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 };
  await coveredBy(s, [window]);
  s.moved([]);
  await s.step(100);
  s.moved([window]);
  for (let i = 0; i < 12; i += 1) await s.step(100);
  const snapshot = s.sent.filter((m) => m.type === 'surfaces').at(-1);
  const covered = s.sent.filter((m) => m.type === 'covered' && m.w).at(-1);
  assert.equal(covered?.type === 'covered' && covered.w?.generation, 2);
  assert.equal(snapshot?.type === 'surfaces' && snapshot.windows[0]?.generation, 2);
});

test('y-down helper (Windows): scene geometry stays in helper pixels and a push goes out 0.2 s after its reply', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'], helperY });
  s.setWindows([{ id: 640, x: 342, y: 120, w: 600, h: 600 }]);
  // agentd: the drop pushes once and she braces after it
  let braced = false;
  s.decide((scene) => {
    braced ||= scene.her === 'dropped';
    if (!braced) return { mask: [640], why: 'behind' };
    const push = scene.her === 'dropped' ? { window_id: 640, generation: 1, direction: -1, hand_y: 590 } : null;
    return { mask: [], pose: { peek: 0, push: -1 }, push, why: 'brace' };
  });
  playing(s);
  await s.step(200);
  const scene = s.scenes.at(-1)?.scene;
  assert.deepEqual([scene?.y_down, scene?.body, scene?.windows[0]?.frame], [true, { x: 300, y: 450, w: 100, h: 280 }, { x: 342, y: 120, w: 600, h: 600 }]);
  assert.deepEqual(s.pose()?.rects, [{ x: 342, y: 120, w: 600, h: 600 }]);
  s.message({ type: 'drag', phase: 'begin' });
  await s.step(20);
  s.message({ type: 'drag', phase: 'end' });
  await s.step(20);
  assert.equal(s.scenes.at(-1)?.scene?.her, 'dropped');
  assert.equal(s.pose()?.push, -1);
  assert.equal(s.ops().includes('windows.nudge'), false);
  await s.step(220);
  assert.deepEqual(s.requests.filter(([op]) => op === 'windows.nudge').map(([, p]) => [p.window_id, p.direction, p.contact_y]), [[640, -1, 590]]);
});

test('a play\'s scene body is her standing box in either capsule space, however her pose moves the capsules', async () => {
  for (const space of ['global', 'window'] as const) {
    const s = setup({ capabilities: ['surfaces', 'window_play'], helperY });
    s.source.helper(true);
    s.hello();
    const origin = space === 'window' ? { x: 100, y: 100 } : { x: 0, y: 0 };
    s.message({ type: 'window_frame', display_id: 1, frame: { ...origin, w: 400, h: 600 } });
    for (const top of [100, 40, 160]) {
      s.message({ type: 'hit_capsules', space, capsules: [{ a: [200, top], b: [200, 400], r: 60 }], stand: [150, 50, 100, 500] });
      await s.step(200);
      assert.deepEqual(s.scenes.at(-1)?.scene?.body, { x: 150 + origin.x, y: 50 + origin.y, w: 100, h: 500 }, `${space}, capsule top ${top}`);
    }
  }
});

test('Her display\'s Dock shown at the bottom goes out first and agentd\'s scene leaves it out; hidden while she sits on it, its track is gone within 0.5 s', async () => {
  const s = setup();
  // The Dock's tiles 200...840 in a 70 pt band under the visible frame.
  s.setScreens(ok({ screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 805 },
    dock: { x: 200, y: 834, width: 640, height: 62 }, scale: 2, primary: true }] }));
  playing(s);
  await s.step(20);
  const snapshot = s.sent.flatMap((m) => (m.type === 'surfaces' ? [m.windows] : [])).at(-1)!;
  assert.deepEqual(snapshot.map((w) => [w.window_id, w.order, w.frame]), [[2147483647, 0, { x: 200, y: 0, w: 640, h: 70 }], [640, 1, { x: 200, y: 180, w: 900, h: 600 }]]);
  assert.deepEqual(s.scenes.at(-1)?.scene?.windows.map((w) => w.window_id), [640]);
  s.source.track({ kind: 'track', trackId: 'd', windowId: 2147483647, generation: null });
  await s.step(17);
  s.source.track({ kind: 'attach', trackId: 'd' });
  assert.deepEqual(s.sent.flatMap((m) => (m.type === 'surface' ? [[m.s.track_id, m.s.state]] : [])), [['d', 'tracking']]);
  s.clear();
  s.setScreens(SCREENS);
  for (let i = 0; i < 30; i += 1) await s.step(17);
  assert.deepEqual(s.sent.flatMap((m) => (m.type === 'surface' && m.s.state === 'gone' ? [[m.s.track_id, m.s.reason]] : [])), [['d', 'closed']]);
});

test('Each tick hands the attached track\'s above and the pass-through rects to the link\'s hit exclusions', async () => {
  const s = setup();
  s.source.helper(true);
  s.setWindows([{ id: 6, x: 100, y: 100, w: 300, h: 200 }, { id: 7, x: 0, y: 250, w: 1000, h: 400 }]);
  s.hello();
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [350, 700], b: [350, 800], r: 50 }] });
  await s.step(17);
  assert.deepEqual(s.exclusions.at(-1), { above: [], passThrough: [] }, 'nothing attached');
  s.source.track({ kind: 'track', trackId: 'w', windowId: 7, generation: null });
  await s.step(17);
  s.source.track({ kind: 'attach', trackId: 'w' });
  await s.step(17);
  assert.deepEqual(s.exclusions.at(-1), { above: [{ x: 100, y: 600, w: 300, h: 200 }], passThrough: [] });
  s.source.track({ kind: 'untrack', trackId: 'w' });
  await s.step(17);
  assert.deepEqual(s.exclusions.at(-1), { above: [], passThrough: [] });
  const p = setup();
  p.source.helper(true);
  p.hello();
  p.message({ type: 'window_frame', frame: { x: 100, y: 100, w: 400, h: 600 } });
  p.message({ type: 'hit_capsules', space: 'window', capsules: [{ a: [200, 100], b: [200, 400], r: 60 }] });
  p.setChain([{ role: 'AXButton', native_role: 'AXButton', subrole: null, frame: { x: 240, y: 370, width: 120, height: 30 } }]);
  p.setCursor({ x: 300, y: 505 });
  await p.step(17);
  await p.step(17);
  assert.deepEqual(p.exclusions.at(-1), { above: [], passThrough: [{ x: 240, y: 500, w: 120, h: 30 }] });
  p.setCursor({ x: 1400, y: 50 });
  await p.step(2000);
  assert.deepEqual(p.exclusions.at(-1), { above: [], passThrough: [] }, 'expired after 2 s');
});

/** Her body at global (150..250, 350..650), under the front app's window `id` over the main display's top left. */
async function coveredBy(s: ReturnType<typeof setup>, list: W[], front: () => void = () => s.changed({ reason: 'front_app', front_pid: 702 })) {
  s.source.helper(true);
  s.setWindows(list);
  front();
  s.hello();
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [200, 400], b: [200, 600], r: 50 }] });
  for (let i = 0; i < 25; i += 1) await s.step(20);
}

test('A pause ends the cover at once with `covered` null', async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  s.message({ type: 'drag', phase: 'begin' });
  await s.step(20);
  assert.deepEqual(s.covered(), [6, null]);
  assert.ok(s.logs.includes('SURFACES cover left'));
});

test("The avatar's own window in front is never a cover", async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 4100, x: 0, y: 0, w: 600, h: 600 }],
    () => s.changed({ reason: 'front_app', front_pid: 4100 }));
  assert.deepEqual(s.covered(), []);
  assert.ok(!s.logs.includes('SURFACES cover entered'));
});

test('Windows: with a helperY that keeps the y, the probe point and the pass_through rect stay in the helper\'s pixels', async () => {
  const s = setup({ helperY });
  s.source.helper(true);
  s.hello();
  s.message({ type: 'window_frame', frame: { x: 100, y: 100, w: 400, h: 600 } });
  s.message({ type: 'hit_capsules', space: 'window', capsules: [{ a: [200, 100], b: [200, 400], r: 60 }] });
  s.setChain([{ role: 'AXButton', native_role: 'AXButton', subrole: null, frame: { x: 240, y: 370, width: 120, height: 30 } }]);
  s.setCursor({ x: 300, y: 505 });
  await s.step(17);
  assert.deepEqual(s.requests.find(([op]) => op === 'ax.hit_chain')?.[1], { point: { x: 300, y: 505 }, exclude_pids: [77, 4100] });
  assert.deepEqual(s.sent.filter((m) => m.type === 'pass_through'), [{ type: 'pass_through', rects: [{ x: 240, y: 370, w: 120, h: 30 }] }]);
});

test('Without the Accessibility grant the pass-through probe backs off for 60 s; the first probe that answers restores its pace', async () => {
  const probesOver = async (s: ReturnType<typeof setup>, ms: number) => {
    s.clear();
    for (let t = 0; t < ms; t += 100) await s.step(100);
    return s.ops().filter((op) => op === 'ax.hit_chain').length;
  };
  const near = () => {
    const s = setup();
    s.source.helper(true);
    s.hello();
    s.message({ type: 'window_frame', frame: { x: 100, y: 100, w: 400, h: 600 } });
    s.message({ type: 'hit_capsules', space: 'window', capsules: [{ a: [200, 100], b: [200, 400], r: 60 }] });
    s.setCursor({ x: 300, y: 505 });
    return s;
  };
  const granted = near();
  assert.equal(await probesOver(granted, 10_000), 100, 'granted: one probe per 0.1 s tick');
  const s = near();
  s.setAxDenied(true);
  assert.equal(await probesOver(s, 59_000), 1, 'refused: one probe, then none within 60 s');
  s.setAxDenied(false);
  assert.ok(await probesOver(s, 1_500) > 0, 'granted again: a probe after 60 s');
  assert.equal(await probesOver(s, 1_000), 10, 'that probe answered: one probe per 0.1 s tick again');
});

test('a lost renderer ends its tracks and reads; a new hello starts over with generation 1 and seq 0', async () => {
  const s = setup();
  s.source.helper(true);
  s.hello();
  await s.step(17);
  s.source.track({ kind: 'track', trackId: 'a', windowId: 640, generation: null });
  s.emit({ kind: 'lost', reason: 'EOF' });
  s.clear();
  await s.step(1000);
  assert.deepEqual(s.ops(), []);
  assert.equal(s.sent.length, 0);
  s.hello();
  await s.step(17);
  assert.deepEqual(s.sent.map((m) => m.type === 'surfaces' && [m.seq, m.windows[0]!.generation]), [[0, 1]]);
});

/** Counts `JSON.stringify` calls while `run` runs. */
async function serializations(run: () => Promise<void>): Promise<number> {
  const stringify = JSON.stringify;
  let n = 0;
  JSON.stringify = ((...a: Parameters<typeof stringify>) => { n += 1; return stringify(...a); }) as typeof stringify;
  try { await run(); } finally { JSON.stringify = stringify; }
  return n;
}

test('Idle at 60 Hz while masked: an unchanged re-read rebuilds no scene and serializes nothing; a window, her body, the pointer or a display that changes is taken on the next tick', async () => {
  // A scene build converts y twice (`y_down`), and so does each read's Dock seat check before an equal read stops it.
  let conversions = 0;
  const y: HelperY = (top, height, main) => { conversions += 1; return appKitY(top, height, main); };
  const s = setup({ capabilities: ['surfaces', 'opacity', 'pass_through', 'window_play'], helperY: y });
  s.decide(() => ({ mask: [640] }));
  s.setCursor({ x: 1400, y: 50 });
  playing(s);
  const ticks = async (n: number) => { for (let i = 0; i < n; i += 1) await s.step(1000 / 60); };
  await ticks(60);
  assert.deepEqual(s.pose()?.rects, [{ x: 200, y: 180, w: 900, h: 600 }], 'masked: a read every 0.25 s');
  s.clear();
  conversions = 0;
  const posted = s.scenes.length;
  const idle = await serializations(() => ticks(120));
  const reads = s.ops().filter((op) => op === 'windows.list').length;
  const screenReads = s.ops().filter((op) => op === 'screens.list').length;
  const builds = (conversions - reads * 2 - screenReads * 2) / 2;
  const replies = s.scenes.length - posted;
  console.log(`IDLE surfaces per second: windows.list ${reads / 2}, scene builds ${builds / 2}, JSON.stringify ${idle / 2}, scene posts ${replies / 2}`);
  assert.equal(builds, 0, 'no scene build');
  assert.equal(replies, 1, 'the heartbeat post');
  assert.equal(idle, 2, 'one pose comparison, for the new decision object of its reply');
  assert.equal(s.sent.length, 0);

  s.moved([{ id: 640, x: 260, y: 120, w: 900, h: 600 }]);
  conversions = 0;
  await ticks(1);
  assert.ok(conversions > 2, 'the moved window is read and the scene rebuilt on the next tick');
  assert.deepEqual(s.pose()?.rects, [{ x: 260, y: 180, w: 900, h: 600 }], 'the mask follows it on that tick');
  await ticks(6);
  assert.equal(s.scenes.at(-1)?.scene?.windows[0]?.frame.x, 260, 'and agentd sees it within SCENE.gap');

  conversions = 0;
  await ticks(1);
  const quiet = conversions;
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [450, 500], b: [450, 680], r: 50 }] });
  conversions = 0;
  await ticks(1);
  assert.equal(conversions, quiet + 2, 'her moved body rebuilds the scene on the next tick');
  await ticks(15);
  assert.equal(s.scenes.at(-1)?.scene?.body.x, 400, 'and agentd sees it within SCENE.walkGap');

  s.clear();
  s.setCursor({ x: 470, y: 600 });
  await ticks(1);
  s.setCursor({ x: 480, y: 600 });
  await ticks(1);
  assert.ok(s.ops().includes('windows.list'), 'a pointer moving near her asks for a read on the next tick');

  s.clear();
  s.changed({ reason: 'screens' });
  await ticks(1);
  assert.deepEqual(s.ops().slice(0, 2), ['screens.list', 'windows.list'], 'a display change reads the displays again on the next tick');
});

test('Idle while she sits on a window: each unchanged read at the seat pace rebuilds no surfaces and serializes nothing; a move goes out on the read that sees it', async () => {
  let conversions = 0;
  const y: HelperY = (top, height, main) => { conversions += 1; return appKitY(top, height, main); };
  const s = setup({ helperY: y });
  s.source.helper(true);
  s.setWindows([{ id: 6, x: 100, y: 100, w: 300, h: 200 }, { id: 7, x: 0, y: 250, w: 1000, h: 400 }]);
  s.hello();
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [350, 700], b: [350, 800], r: 50 }] });
  await s.step(17);
  s.source.track({ kind: 'track', trackId: 'w', windowId: 7, generation: null });
  await s.step(17);
  s.source.track({ kind: 'attach', trackId: 'w' });
  const ticks = async (n: number) => { for (let i = 0; i < n; i += 1) await s.step(1000 / 60); };
  await ticks(30);
  s.clear();
  conversions = 0;
  const idle = await serializations(() => ticks(120));
  const reads = s.ops().filter((op) => op === 'windows.list').length;
  const keepalives = s.sent.filter((m) => m.type === 'surface').length;
  console.log(`IDLE seated per second: windows.list ${reads / 2}, y conversions ${conversions / 2}, JSON.stringify ${idle / 2}, keepalives ${keepalives / 2}`);
  assert.ok(reads >= 100, 'reads at the seat pace');
  assert.equal(idle, 0, 'no serialization');
  assert.ok(keepalives >= 16, 'the keepalive still goes out every 0.1 s, on the tick after');

  s.clear();
  s.setWindows([{ id: 6, x: 100, y: 100, w: 300, h: 200 }, { id: 7, x: 0, y: 260, w: 1000, h: 400 }]);
  await ticks(1);
  const moved = s.sent.flatMap((m) => (m.type === 'surface' && m.s.state === 'tracking' ? [m.s.window.frame] : []));
  assert.deepEqual(moved, [{ x: 0, y: 240, w: 1000, h: 400 }], 'the read that sees the move sends it');
});

test('Idle at 60 Hz while masked, a read with the same windows takes a new set of excluded pids or new displays on the next read', async () => {
  const s = setup({ capabilities: ['surfaces', 'opacity', 'pass_through', 'window_play'] });
  s.decide(() => ({ mask: [640] }));
  s.setCursor({ x: 1400, y: 50 });
  playing(s);
  const ticks = async (n: number) => { for (let i = 0; i < n; i += 1) await s.step(1000 / 60); };
  await ticks(60);
  assert.deepEqual(s.scenes.at(-1)?.scene?.windows.map((w) => [w.window_id, w.display_id]), [[640, 1]]);

  s.setScreens(ok({ screens: [{ display_id: 2, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 875 }, scale: 2, primary: true }] }));
  s.changed({ reason: 'screens' });
  await ticks(30);
  assert.deepEqual(s.scenes.at(-1)?.scene?.windows.map((w) => [w.window_id, w.display_id]), [[640, 2]], 'the window is on the new display');

  s.setOwnPids([77, 702]);
  await ticks(30);
  assert.deepEqual(s.scenes.at(-1)?.scene?.windows, [], 'a window of a newly excluded pid leaves the scene');
  assert.deepEqual(s.pose()?.rects, [], 'and the mask');
});

test('Idle at 60 Hz, her stand moving off her visual rebuilds the scene, as does a new set of windows her annotations are on', async () => {
  const s = setup({ capabilities: ['surfaces', 'opacity', 'window_play'] });
  s.setWindows([{ id: 640, x: 200, y: 120, w: 900, h: 600 }, { id: 641, x: 1200, y: 600, w: 200, h: 200 }]);
  s.setCursor({ x: 1400, y: 50 });
  playing(s);
  const ticks = async (n: number) => { for (let i = 0; i < n; i += 1) await s.step(1000 / 60); };
  const visual = [280, 430, 140, 320];
  for (const stand of [[300, 450, 100, 280], [310, 450, 100, 280], [310, 460, 100, 280], [310, 460, 110, 280], [310, 460, 110, 290]]) {
    s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [350, 500], b: [350, 680], r: 50 }], stand, visual });
    await ticks(20);
    const scene = s.scenes.at(-1)?.scene;
    assert.deepEqual(scene?.body, { x: stand[0], y: stand[1], w: stand[2], h: stand[3] }, `stand ${stand}`);
    assert.deepEqual(scene?.visual, { x: 280, y: 430, w: 140, h: 320 });
  }

  assert.deepEqual(s.scenes.at(-1)?.scene?.pointed, []);
  s.source.point([641]);
  await ticks(20);
  assert.deepEqual(s.scenes.at(-1)?.scene?.pointed.map((w) => w.window_id), [641], 'the window she points at');
  s.source.point([]);
  await ticks(20);
  assert.deepEqual(s.scenes.at(-1)?.scene?.pointed, [], 'and none once she points at none');
});
