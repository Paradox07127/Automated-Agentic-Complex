// The surface source (src/main/surfaces/): each tick's surfaces and the link's track
// handling, on a fake platform helper, a fake link and a fake clock. Nothing here reads the real system's windows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY, type AttentionSample, type HelperY, helperY } from '../src/common/attention.ts';
import type { Box } from '../src/common/c3.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import type { SurfaceWindow } from '../src/common/surfaces.ts';
import type { LinkEvent, SurfaceUpdate } from '../src/main/renderer/link.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { type SurfaceLink, startSurfaces } from '../src/main/surfaces/source.ts';
import { restDecision, type WindowDecision, type WindowPose, type WindowScene } from '../src/common/window-scene.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
/** A `screen`: 1440×900 with a 25 pt menu bar. */
const SCREENS = ok({ screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 875 }, scale: 2, primary: true }] });
type W = { id: number; pid?: number; x: number; y: number; w: number; h: number; alpha?: number };
const windows = (list: W[]) => ok({ windows: list.map((w) => ({ window_id: w.id, pid: w.pid ?? 702, bounds: { x: w.x, y: w.y, width: w.w, height: w.h }, layer: 0, alpha: w.alpha ?? 1 })) });


type Sent = { type: 'surfaces'; seq: number; windows: SurfaceWindow[] } | { type: 'surface'; s: SurfaceUpdate }
  | { type: 'covered'; w: { window_id: number; generation: number; frame: Box } | null } | { type: 'pass_through'; rects: Box[] } | { type: 'window_play'; pose: WindowPose };

/** agentd's reply to a scene: a partial decision over rest, or a status. */
type Decide = (scene: WindowScene) => Partial<WindowDecision> | number;

function setup(o: { capabilities?: string[]; fail?: string; helperY?: HelperY; watch?: HelperAnswer } = {}) {
  let clock = 1000;
  let stay = false;
  let fire: (() => void) | null = null;
  let windowList: W[] = [{ id: 640, x: 200, y: 120, w: 900, h: 600 }];
  let screens = SCREENS;
  let chain: Record<string, unknown>[] = [];
  /** While set, each `windows.list` waits here for `release`. */
  let held: ((a: HelperAnswer) => void)[] | null = null;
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
    request: async (op: string, params: Record<string, unknown> = {}): Promise<HelperAnswer> => {
      requests.push([op, params]);
      if (op === 'screens.list') return screens;
      if (op === 'windows.list' && o.fail) return { ok: false, error: { code: o.fail } };
      if (op === 'windows.list') return held ? new Promise<HelperAnswer>((r) => held!.push(r)) : windows(windowList);
      if (op === 'workspace.watch') return o.watch ?? ok({ watching: true });
      if (op === 'ax.hit_chain') return ok({ pid: 702, chain });
      return { ok: false, error: { code: 'unsupported' } };
    },
  };
  const workspace = new WorkspaceWatch(helper);
  const source = startSurfaces({
    helper, workspace,
    link, cursor: () => cursor, ownPids: () => [77],
    windowScene: async (seq, scene) => {
      scenes.push({ seq, scene });
      if (posts) await new Promise<void>((r) => posts!.push(r));
      const r = scene === null ? {} : decide(scene);
      return typeof r === 'number' ? { status: r, body: null } : { status: 200, body: { ...restDecision, ...r, seq } };
    },
    pointerDown: () => press !== null, press: () => press,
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
    setWindows: (l: W[]) => { windowList = l; }, setScreens: (a: HelperAnswer) => { screens = a; },
    /** The windows change and the next attention sample shows it, as the front window's AX geometry notification brings. */
    moved: (l: W[]) => {
      windowList = l;
      const w = l[0];
      source.sampled({ front: w ? { pid: w.pid ?? 702, windowId: w.id } : null,
        frontBounds: w ? { x: w.x, y: w.y, width: w.w, height: w.h } : null } as AttentionSample);
    }, setChain: (c: Record<string, unknown>[]) => { chain = c; },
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

test('the window rim stays fixed when extending a hand widens the silhouette', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 641, x: 390, y: 100, w: 380, h: 700 }]);
  playing(s);
  const rim = { x: 0.14, y: 0.68 };
  s.decide(() => ({ pose: { peek: 0, push: 1, rim }, why: 'support' }));
  s.message({ type: 'hit_capsules', space: 'global', stand: [300, 450, 100, 280],
    capsules: [{ a: [350, 500], b: [490, 680], r: 50 }] });
  await s.step(200);
  await s.step(200);
  assert.deepEqual(s.scenes.at(-1)?.scene?.body, { x: 300, y: 450, w: 100, h: 280 });
  assert.deepEqual(s.pose(), { rects: [], peek: 0, push: 1, climb: 0, rim });
});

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

test('agentd\'s peek goes to the renderer as its lean between the signs; one past 1 is no reply', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 641, x: 200, y: 100, w: 380, h: 700 }]);
  playing(s);
  s.decide(() => ({ mask: [641], pose: { peek: 0.65, push: 0 }, why: 'peek' }));
  await s.step(200);
  assert.equal(s.pose()?.peek, 0.65);
  s.decide(() => ({ mask: [641], pose: { peek: 1.5, push: 0 }, why: 'peek', recheck_s: 0.1 }));
  await s.step(2200);
  assert.equal(s.pose()?.peek, 0, 'an invalid reply rests her');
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

test('a null scene during an in-flight post is sent after it, not dropped; a 500 is logged once and falls back to rest', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.decide(() => ({ mask: [640], why: 'behind' }));
  s.setWindows([{ id: 640, x: 200, y: 100, w: 900, h: 700 }]);
  playing(s);
  await s.step(200);
  assert.equal(s.pose()?.rects.length, 1);
  s.decide(() => 500);
  for (let i = 0; i < 3; i += 1) await s.step(2100);
  assert.deepEqual(s.pose()?.rects, [], 'no reply: she is not masked');
  assert.deepEqual(s.logs.filter((l) => l.startsWith('SURFACES window_scene 500')), ['SURFACES window_scene 500']);
  s.holdPosts();
  await s.step(2100);
  const inFlight = s.scenes.length;
  s.source.stop();
  await settle(20);
  assert.equal(s.scenes.length, inFlight, 'one post at a time');
  await s.answer();
  assert.deepEqual(s.scenes.slice(inFlight).map((p) => p.scene), [null]);
  assert.ok(s.scenes.every((p, i) => i === 0 || p.seq > s.scenes[i - 1]!.seq));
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

test('a restart\'s null scene waiting behind an in-flight post goes out before any newer scene', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 640, x: 200, y: 100, w: 900, h: 700 }]);
  playing(s);
  await s.step(200);
  s.holdPosts();
  s.setWindows([{ id: 640, x: 260, y: 100, w: 900, h: 700 }]);
  await s.step(200);
  const inFlight = s.scenes.length;
  s.message({ type: 'character_changed' });
  await s.step(20);
  await s.step(150);
  await s.answer();
  await s.answer();
  assert.deepEqual(s.scenes.slice(inFlight).map((p) => p.scene && p.scene.her), [null, 'free']);
});

test('while she is masked windows are read every 0.25 s and at agentd\'s recheck_s; unmasked the idle rate stays', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.decide(() => ({ mask: [640], why: 'behind' }));
  s.setWindows([{ id: 640, x: 200, y: 100, w: 900, h: 700 }]);
  playing(s);
  await s.step(200);
  s.clear();
  const reads = async (ms: number) => {
    const before = s.ops().filter((op) => op === 'windows.list').length;
    for (let t = 0; t < ms; t += 1000 / 60) await s.step(1000 / 60);
    return s.ops().filter((op) => op === 'windows.list').length - before;
  };
  assert.ok(await reads(1000) >= 4, 'masked');
  s.decide(() => ({ mask: [640], why: 'full_cover_wait', recheck_s: 0.1 }));
  s.setWindows([{ id: 640, x: 260, y: 100, w: 900, h: 700 }]);
  await reads(300);
  assert.ok(await reads(1000) >= 8, 'a full cover is pending');
  s.decide(() => ({ mask: [], why: 'front' }));
  s.setWindows([{ id: 640, x: 200, y: 100, w: 900, h: 700 }]);
  await reads(300);
  assert.equal(await reads(1000), 0, 'not masked: only on an event');
});

test('walking with no window change posts at most 4 scenes a second', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 640, x: 900, y: 100, w: 400, h: 300 }]);
  playing(s);
  await s.step(200);
  const posted = s.scenes.length;
  for (let i = 0; i < 60; i += 1) {
    s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [350 + i * 2, 500], b: [350 + i * 2, 680], r: 50 }] });
    await s.step(1000 / 60);
  }
  assert.ok(s.scenes.length - posted <= 4, `${s.scenes.length - posted} posts`);
  assert.ok(s.scenes.length - posted >= 3);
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

test('a mouse press away from windows does not raise the read rate; a press on a title band near her reads at 30 Hz', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 640, x: 200, y: 100, w: 900, h: 700 }]);
  playing(s);
  s.setCursor({ x: 1400, y: 880 });
  await s.step(17);
  await s.step(17);
  s.clear();
  s.setPress({ x: 1400, y: 880 });
  for (let i = 0; i < 12; i += 1) await s.step(1000 / 60);
  assert.equal(s.ops().filter((op) => op === 'windows.list').length, 0, 'a press far from her and from any window');
  s.setPress({ x: 600, y: 790 });
  for (let i = 0; i < 12; i += 1) await s.step(1000 / 60);
  assert.ok(s.ops().filter((op) => op === 'windows.list').length >= 5, 'a press on a title band near her');
  s.setWindows([{ id: 640, x: 230, y: 100, w: 900, h: 700 }]);
  await s.step(40);
  assert.equal(s.scenes.at(-1)?.scene?.window_drag, true);
  // the window follows the pointer down, away from where the press began: still the same drag
  const posted = s.scenes.length;
  s.setWindows([{ id: 640, x: 230, y: 220, w: 900, h: 700 }]);
  for (let i = 0; i < 6; i += 1) await s.step(40);
  const moved = s.scenes.slice(posted).find((x) => x.scene?.windows.some((w) => w.window_id === 640 && w.frame.y !== 100));
  assert.equal(moved?.scene?.window_drag, true, 'a window dragged off the press point');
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

test('a far window her annotations are on goes out in the scene\'s pointed within 0.3 s, never in windows nor twice', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 640, x: 342, y: 270, w: 600, h: 600 }, { id: 650, x: 1100, y: 100, w: 300, h: 200 }]);
  playing(s);
  await s.step(200);
  await s.step(200);
  const ids = (key: 'windows' | 'pointed') => s.scenes.at(-1)?.scene?.[key].map((w) => w.window_id);
  assert.deepEqual([ids('windows'), ids('pointed')], [[640], []]);
  const within = async (what: string, wanted: number[]) => {
    const posted = s.scenes.length;
    for (let ms = 0; ms < 300 && s.scenes.length === posted; ms += 1000 / 60) await s.step(1000 / 60);
    assert.deepEqual([ids('windows'), ids('pointed')], [[640], wanted], what);
  };
  s.source.point([650, 640]);
  await within('pointed', [650]);
  const far = s.scenes.at(-1)?.scene?.pointed[0];
  assert.deepEqual([far?.display_id, far?.frame, Object.keys(far ?? {}).sort()],
    [1, { x: 1100, y: 600, w: 300, h: 200 }, ['display_id', 'edges', 'frame', 'generation', 'order', 'window_id']]);
  s.source.point([]);
  await within('cleared', []);
});

test('a window opened behind the others is in pointed once her annotation is on it: pointing asks for a fresh list', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 640, x: 342, y: 270, w: 600, h: 600 }]);
  playing(s);
  await s.step(200);
  await s.step(200);
  // No workspace event tells of it: the front app did not change.
  s.setWindows([{ id: 640, x: 342, y: 270, w: 600, h: 600 }, { id: 650, x: 1100, y: 100, w: 300, h: 200 }]);
  s.source.point([650]);
  const posted = s.scenes.length;
  for (let ms = 0; ms < 300 && s.scenes.length === posted; ms += 1000 / 60) await s.step(1000 / 60);
  assert.deepEqual(s.scenes.at(-1)?.scene?.pointed.map((w) => w.window_id), [650]);
});

test('a window her annotations stay on that moved behind the others is where it moved to once her next annotation is on it', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 640, x: 342, y: 270, w: 600, h: 600 }, { id: 650, x: 1100, y: 100, w: 300, h: 200 }]);
  playing(s);
  await s.step(200);
  await s.step(200);
  const posted = async () => {
    const before = s.scenes.length;
    for (let ms = 0; ms < 300 && s.scenes.length === before; ms += 1000 / 60) await s.step(1000 / 60);
    return s.scenes.at(-1)?.scene?.pointed[0]?.frame;
  };
  s.source.point([650]);
  assert.deepEqual(await posted(), { x: 1100, y: 600, w: 300, h: 200 });
  // No workspace event tells of the move: the front app did not change.
  s.setWindows([{ id: 640, x: 342, y: 270, w: 600, h: 600 }, { id: 650, x: 900, y: 500, w: 300, h: 200 }]);
  s.source.point([650, 650]);
  assert.deepEqual(await posted(), { x: 900, y: 200, w: 300, h: 200 });
});

test('scenes go out on a change and every 2 s while there is one; stop posts null', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 640, x: 342, y: 270, w: 600, h: 600 }]);
  playing(s);
  await s.step(200);
  const first = s.scenes.length;
  assert.ok(first >= 1);
  await s.step(1000);
  assert.equal(s.scenes.length, first, 'nothing changed');
  await s.step(1100);
  assert.equal(s.scenes.length, first + 1, 'the heartbeat');
  s.source.stop();
  await settle(20);
  assert.equal(s.scenes.at(-1)?.scene, null);
});

test('nothing is read before the helper runs and a renderer has said hello; after hello one snapshot goes out', async () => {
  const s = setup();
  await s.step(20);
  s.source.helper(true);
  await s.step(20);
  assert.deepEqual(s.ops(), ['workspace.watch'], 'no renderer yet');
  s.hello();
  await s.step(20);
  assert.deepEqual(s.ops(), ['workspace.watch', 'screens.list', 'windows.list']);
  assert.deepEqual(s.sent.map((m) => m.type === 'surfaces' && [m.seq, m.windows.map((w) => w.window_id)]), [[0, [640]]]);
});

test('without the helper nothing is read; a failed read sends nothing and is logged once per code', async () => {
  const s = setup();
  s.hello();
  await s.step(20);
  assert.deepEqual(s.ops(), []);
  const failing = setup({ fail: 'internal' });
  failing.source.helper(true);
  failing.hello();
  await failing.step(20);
  failing.changed({ reason: 'front_app', front_pid: 702 });
  await failing.step(20);
  assert.deepEqual(failing.ops(), ['workspace.watch', 'screens.list', 'windows.list', 'windows.list']);
  assert.equal(failing.sent.length, 0);
  assert.deepEqual(failing.logs, ['SURFACES windows.list failed code=internal']);
});

test('Workspace.changed reads again at once; a screens change reads the displays too', async () => {
  const s = setup();
  s.source.helper(true);
  s.hello();
  await s.step(17);
  s.clear();
  s.changed({ reason: 'front_app', front_pid: 702 });
  await s.step(17);
  assert.deepEqual(s.ops(), ['windows.list']);
  s.changed({ reason: 'screens', front_pid: 702 });
  await s.step(17);
  assert.deepEqual(s.ops(), ['windows.list', 'screens.list', 'windows.list']);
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

test('A track is answered on the next read and polled at 30 Hz; the fifth is gone too_many; untrack stops it', async () => {
  const s = setup();
  s.source.helper(true);
  s.hello();
  await s.step(17);
  s.clear();
  s.source.track({ kind: 'track', trackId: 'a', windowId: 640, generation: null });
  await s.step(17);
  assert.deepEqual(s.sent.map((m) => m.type === 'surface' && [m.s.track_id, m.s.state]), [['a', 'tracking']]);
  s.clear();
  for (let i = 0; i < 6; i += 1) await s.step(1000 / 60);
  assert.equal(s.ops().filter((op) => op === 'windows.list').length, 3, 'one read per 1/30 s');
  for (const id of ['b', 'c', 'd']) s.source.track({ kind: 'track', trackId: id, windowId: 640, generation: null });
  s.clear();
  s.source.track({ kind: 'track', trackId: 'e', windowId: 640, generation: null });
  assert.deepEqual(s.sent, [{ type: 'surface', s: { track_id: 'e', state: 'gone', reason: 'too_many' } }]);
  for (const id of ['a', 'b', 'c', 'd']) s.source.track({ kind: 'untrack', trackId: id });
  s.clear();
  await s.step(200);
  assert.ok(!s.sent.some((m) => m.type === 'surface'), 'no keepalive after untrack');
});

test('While she sits on a tracked window (attached) it is read and sent every ~16 ms tick; detached, read at 30 Hz again', async () => {
  const s = setup();
  s.source.helper(true);
  s.hello();
  await s.step(17);
  s.source.track({ kind: 'track', trackId: 'a', windowId: 640, generation: null });
  await s.step(17);
  s.source.track({ kind: 'attach', trackId: 'a' });
  await s.step(17);
  // The window dragged 10 pt every tick.
  const ticks = async () => {
    s.clear();
    for (let i = 0; i < 6; i += 1) {
      s.setWindows([{ id: 640, x: 210 + 10 * i, y: 120, w: 900, h: 600 }]);
      await s.step(1000 / 60);
    }
    return { reads: s.ops().filter((op) => op === 'windows.list').length,
      frames: s.sent.filter((m) => m.type === 'surface' && m.s.state === 'tracking').length };
  };
  assert.deepEqual(await ticks(), { reads: 6, frames: 6 }, 'seated: one read and one frame per tick');
  s.source.track({ kind: 'attach', trackId: null });
  await s.step(17);
  assert.equal((await ticks()).reads, 3, 'off the seat: one read per 1/30 s');
});

test('A request that arrives during a read waits for the next read', async () => {
  const s = setup();
  s.source.helper(true);
  s.hello();
  await s.step(17);
  s.clear();
  s.hold();
  s.changed({ reason: 'front_app', front_pid: 702 });
  await s.step(17);
  s.source.track({ kind: 'track', trackId: 'a', windowId: 640, generation: null });
  await s.release([]);
  assert.ok(!s.sent.some((m) => m.type === 'surface'), 'the read in flight was dispatched before the track');
  assert.deepEqual(s.ops(), ['windows.list', 'windows.list'], 'the track asked for another read at once');
  await s.release([{ id: 640, x: 200, y: 120, w: 900, h: 600 }]);
  assert.deepEqual(s.sent.filter((m) => m.type === 'surface').map((m) => m.type === 'surface' && m.s.state), ['tracking']);
});

test('Attach puts above on the attached track; the avatar\'s own windows never count', async () => {
  const s = setup();
  s.source.helper(true);
  s.setWindows([{ id: 9, pid: 4100, x: 300, y: 100, w: 200, h: 200 }, { id: 6, x: 100, y: 100, w: 300, h: 200 }, { id: 7, x: 0, y: 250, w: 1000, h: 400 }]);
  s.hello();
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [350, 700], b: [350, 800], r: 50 }] });
  await s.step(17);
  const snapshot = s.sent[0];
  assert.deepEqual(snapshot?.type === 'surfaces' && snapshot.windows.map((w) => w.window_id), [6, 7]);
  s.source.track({ kind: 'track', trackId: 'w', windowId: 7, generation: null });
  await s.step(17);
  s.clear();
  s.source.track({ kind: 'attach', trackId: 'w' });
  await s.step(17);
  const surface = s.sent.find((m) => m.type === 'surface');
  assert.deepEqual(surface?.type === 'surface' && surface.s.state === 'tracking' && surface.s.window.above, [{ x: 100, y: 600, w: 300, h: 200 }]);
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

test('Entering or leaving a cover lets the next cursor sample through', async () => {
  const s = setup();
  s.source.helper(true);
  s.setWindows([{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  s.changed({ reason: 'front_app', front_pid: 702 });
  s.hello();
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [200, 400], b: [200, 600], r: 50 }] });
  for (let i = 0; i < 25; i += 1) await s.step(20);
  assert.equal(s.cursorMoves, 1);
  for (let i = 0; i < 5; i += 1) await s.step(20);
  assert.equal(s.cursorMoves, 1, 'only on a change');
  s.message({ type: 'drag', phase: 'begin' });
  await s.step(20);
  assert.equal(s.cursorMoves, 2);
});

test('agentd\'s `covered` for the front app\'s window over her goes to the renderer; null when a reply drops it', async () => {
  const s = setup();
  s.source.helper(true);
  s.setWindows([{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  s.changed({ reason: 'front_app', front_pid: 702 });
  s.hello();
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [200, 400], b: [200, 600], r: 50 }] });
  for (let i = 0; i < 25; i += 1) await s.step(20);
  assert.deepEqual(s.sent.filter((m) => m.type === 'covered'), [{ type: 'covered', w: { window_id: 6, generation: 1, frame: { x: 0, y: 300, w: 600, h: 600 } } }]);
  assert.ok(s.logs.includes('SURFACES cover entered'));
  s.clear();
  s.moved([{ id: 6, pid: 702, x: 900, y: 0, w: 400, h: 400 }]);
  for (let i = 0; i < 25; i += 1) await s.step(20);
  assert.deepEqual(s.sent.filter((m) => m.type === 'covered'), [{ type: 'covered', w: null }]);
});

test('No covered when she does not list opacity', async () => {
  for (const o of [{ capabilities: ['surfaces'] }]) {
    const s = setup(o);
    s.source.helper(true);
    s.setWindows([{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
    s.changed({ reason: 'front_app', front_pid: 702 });
    s.hello();
    s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [200, 400], b: [200, 600], r: 50 }] });
    for (let i = 0; i < 25; i += 1) await s.step(20);
    assert.deepEqual(s.sent.filter((m) => m.type === 'covered'), []);
  }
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

test('A front window over all of her is a share of exactly 1, whatever fractions her box has', async () => {
  const s = setup({ capabilities: ['surfaces', 'window_play'] });
  s.setWindows([{ id: 6, pid: 702, x: 0, y: 0, w: 1400, h: 880 }]);
  s.changed({ reason: 'front_app', front_pid: 702 });
  playing(s);
  s.message({ type: 'hit_capsules', space: 'global', stand: [600.5962424829429, 283.4469518947186, 162.35247162207423, 431.23996664492233],
    capsules: [{ a: [680, 400], b: [680, 600], r: 50 }] });
  for (let i = 0; i < 25; i += 1) await s.step(20);
  assert.equal(s.scenes.at(-1)?.scene?.front?.fraction, 1);
});

test('A pause ends the cover at once with `covered` null', async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  s.message({ type: 'drag', phase: 'begin' });
  await s.step(20);
  assert.deepEqual(s.covered(), [6, null]);
  assert.ok(s.logs.includes('SURFACES cover left'));
});

test('A reply without `covered` withdraws it and sends none while it lasts; the heartbeat asks again', async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  s.setStay(true);
  await s.step(2100);
  for (let i = 0; i < 5; i += 1) await s.step(20);
  assert.deepEqual(s.covered(), [6, null]);
  s.setStay(false);
  await s.step(2100);
  assert.deepEqual(s.covered(), [6, null, 6]);
});

test('Another front window over her sends `covered` again; a window the surfaces do not list sends none', async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  s.moved([{ id: 7, pid: 702, x: 0, y: 0, w: 600, h: 600 }, { id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  for (let i = 0; i < 5; i += 1) await s.step(20);
  assert.deepEqual(s.covered(), [6, 7]);
  const hidden = setup();
  await coveredBy(hidden, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600, alpha: 0 }]);
  assert.ok(hidden.logs.includes('SURFACES cover entered'));
  assert.deepEqual(hidden.covered(), []);
});

test('The covering window moved or resized over her sends `covered` again with its frame; a small move sends none', async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  s.moved([{ id: 6, pid: 702, x: 4, y: 0, w: 600, h: 600 }]);
  for (let i = 0; i < 10; i += 1) await s.step(20);
  assert.deepEqual(s.covered(), [6], 'under 16 pt');
  s.moved([{ id: 6, pid: 702, x: 40, y: 0, w: 600, h: 600 }]);
  for (let i = 0; i < 10; i += 1) await s.step(20);
  s.moved([{ id: 6, pid: 702, x: 40, y: 0, w: 900, h: 600 }]);
  for (let i = 0; i < 10; i += 1) await s.step(20);
  const frames = s.sent.flatMap((m) => (m.type === 'covered' && m.w ? [m.w.frame] : []));
  assert.deepEqual(frames, [{ x: 0, y: 300, w: 600, h: 600 }, { x: 40, y: 300, w: 600, h: 600 }, { x: 40, y: 300, w: 900, h: 600 }]);
});

test('The covering window\'s far side moving 16 pt sends `covered` again though its origin and size each moved less', async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  s.moved([{ id: 6, pid: 702, x: 10, y: 0, w: 610, h: 600 }]);
  for (let i = 0; i < 10; i += 1) await s.step(20);
  assert.deepEqual(s.covered(), [6, 6]);
});

test("The avatar's own window in front is never a cover", async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 4100, x: 0, y: 0, w: 600, h: 600 }],
    () => s.changed({ reason: 'front_app', front_pid: 4100 }));
  assert.deepEqual(s.covered(), []);
  assert.ok(!s.logs.includes('SURFACES cover entered'));
});

test('Without front_pid, before the first workspace.changed the front app comes from the attention sample', async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }], () => s.source.sampled({ front: { pid: 702 } } as AttentionSample));
  assert.deepEqual(s.covered(), [6]);
  // Once the watch has spoken, a sample no longer moves the front app.
  const w = setup();
  await coveredBy(w, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }], () => {
    w.changed({ reason: 'front_app', front_pid: 800 });
    w.source.sampled({ front: { pid: 702 } } as AttentionSample);
  });
  assert.deepEqual(w.covered(), []);
});

test('Workspace.watch\'s front_pid is the front app at start; samples no longer stand in for it', async () => {
  const s = setup({ watch: ok({ watching: true, front_pid: 702 }) });
  s.source.helper(true);
  await settle(20);
  await coveredBy(s, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }], () => s.source.sampled({ front: { pid: 800 } } as AttentionSample));
  assert.deepEqual(s.covered(), [6]);
  const none = setup({ watch: ok({ watching: true, front_pid: null }) });
  none.source.helper(true);
  await settle(20);
  await coveredBy(none, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }], () => none.source.sampled({ front: { pid: 702 } } as AttentionSample));
  assert.deepEqual(none.covered(), [], 'no front app is a front app too');
});

test('workspace.watch is asked for once; a restarted helper gets it from the supervisor, a failed one is asked again', async () => {
  const s = setup();
  s.source.helper(true);
  await s.step(20);
  s.source.helper(false);
  s.source.helper(true);
  await s.step(20);
  assert.deepEqual(s.ops().filter((op) => op === 'workspace.watch').length, 1);
  const failed = setup({ watch: { ok: false, error: { code: 'helper_exited' } } });
  failed.source.helper(true);
  await failed.step(20);
  failed.source.helper(false);
  failed.source.helper(true);
  await failed.step(20);
  assert.deepEqual(failed.ops().filter((op) => op === 'workspace.watch').length, 2);
});

test('A new connection starts uncovered and sends `covered` again', async () => {
  const s = setup();
  await coveredBy(s, [{ id: 6, pid: 702, x: 0, y: 0, w: 600, h: 600 }]);
  s.emit({ kind: 'lost', reason: 'EOF' });
  s.hello();
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [200, 400], b: [200, 600], r: 50 }] });
  for (let i = 0; i < 25; i += 1) await s.step(20);
  assert.deepEqual(s.covered(), [6, 6]);
});

test('Near her the control under the cursor is probed in CG points and sent as pass_through, then [] after 2 s', async () => {
  const s = setup();
  s.source.helper(true);
  s.hello();
  s.message({ type: 'window_frame', frame: { x: 100, y: 100, w: 400, h: 600 } });
  s.message({ type: 'hit_capsules', space: 'window', capsules: [{ a: [200, 100], b: [200, 400], r: 60 }] });
  s.setChain([{ role: 'AXStaticText', native_role: 'AXStaticText', subrole: null, frame: { x: 250, y: 380, width: 40, height: 10 } },
    { role: 'AXButton', native_role: 'AXButton', subrole: null, frame: { x: 240, y: 370, width: 120, height: 30 } }]);
  s.setCursor({ x: 300, y: 505 });
  await s.step(17);
  const probe = s.requests.find(([op]) => op === 'ax.hit_chain');
  assert.deepEqual(probe?.[1], { point: { x: 300, y: 395 }, exclude_pids: [77, 4100] });
  assert.deepEqual(s.sent.filter((m) => m.type === 'pass_through'), [{ type: 'pass_through', rects: [{ x: 240, y: 500, w: 120, h: 30 }] }]);
  s.clear();
  s.setCursor({ x: 1400, y: 50 });
  await s.step(2000);
  assert.deepEqual(s.sent.filter((m) => m.type === 'pass_through'), [{ type: 'pass_through', rects: [] }]);
  assert.ok(!s.requests.some(([op]) => op === 'ax.hit_chain'), 'far from her nothing is probed');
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
