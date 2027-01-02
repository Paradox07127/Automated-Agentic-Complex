import assert from 'node:assert/strict';
import { WindowSpeeds } from '../src/common/window-scene.ts';
import { test } from 'node:test';
import { appKitY, type AttentionSample, type HelperY, helperY } from '../src/common/attention.ts';
import type { Box } from '../src/common/c3.ts';
import { type FakeAnswer, ok } from './fake-helper.ts';
import type { SurfaceUpdate, SurfaceWindow } from '../src/common/surfaces.ts';
import type { LinkEvent } from '../src/main/renderer/link.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { type SurfaceLink, SurfaceSource } from '../src/main/surfaces/source.ts';
import { restDecision, type WindowDecision, type WindowPose, type WindowScene } from '../src/common/window-scene.ts';
import { settle } from './wait.ts';

/** A `screen`: 1440×900 with a 25 pt menu bar. */
const SCREENS = ok({ screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 875 }, scale: 2, primary: true }] });
type W = { id: number; pid?: number; x: number; y: number; w: number; h: number; alpha?: number };
const windows = (list: W[]) => ok({ windows: list.map((w) => ({ window_id: w.id, pid: w.pid ?? 702, bounds: { x: w.x, y: w.y, width: w.w, height: w.h }, layer: 0, alpha: w.alpha ?? 1 })) });

type Sent = { type: 'surfaces'; seq: number; windows: SurfaceWindow[] } | { type: 'surface'; s: SurfaceUpdate }
  | { type: 'covered'; w: { window_id: number; generation: number; frame: Box } | null } | { type: 'pass_through'; rects: Box[] } | { type: 'window_play'; pose: WindowPose }
  | { type: 'window_hit'; hit: NonNullable<WindowDecision['hit']> };

/** agentd's reply to a scene: a partial decision over rest, or a status. */
type Decide = (scene: WindowScene) => Partial<WindowDecision> | number;

function setup(o: { helperY?: HelperY } = {}) {
  let clock = 1000;
  let fire: (() => void) | null = null;
  let windowList: W[] = [{ id: 640, x: 200, y: 120, w: 900, h: 600 }];
  let chain: Record<string, unknown>[] = [];
  const requests: [string, Record<string, unknown>][] = [];
  const sent: Sent[] = [];
  const listeners = new Set<(e: LinkEvent) => void>();
  let paused = false;
  let press: { x: number; y: number } | null = null;
  const logs: string[] = [];
  /** The ops in it wait before they answer, until `release`. */
  const held = new Map<string, (() => void)[]>();
  const refused = new Set<string>();
  const link: SurfaceLink & { hidden: boolean } = {
    hidden: false,
    on: (l) => { listeners.add(l); return () => listeners.delete(l); },
    sendSurfaces: (seq, w) => { sent.push({ type: 'surfaces', seq, windows: w }); return true; },
    sendSurface: (s) => { sent.push({ type: 'surface', s }); return true; },
    sendCovered: (w) => { sent.push({ type: 'covered', w }); return true; },
    sendWindowHit: (hit) => { sent.push({ type: 'window_hit', hit }); return true; },
    sendWindowPlay: (pose) => { sent.push({ type: 'window_play', pose }); return true; },
    sendPassThrough: (rects) => { sent.push({ type: 'pass_through', rects }); return true; },
  };
  const emit = (e: LinkEvent) => { for (const l of listeners) l(e); };
  let cursor = { x: 0, y: 0 };
  let decide: Decide = () => ({});
  const scenes: { seq: number; scene: WindowScene | null }[] = [];
  /** While set, each scene post waits here for `answer`. */
  let posts: (() => void)[] | null = null;
  const helper = {
    request: async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
      requests.push([op, params]);
      if (refused.has(op)) return { ok: false, error: { code: 'timeout', message: '' } };
      const list = windowList;
      if (held.has(op)) await new Promise<void>((done) => held.get(op)!.push(done));
      if (op === 'screens.list') return SCREENS;
      if (op === 'windows.list') return windows(list);
      if (op === 'workspace.watch') return ok({ watching: true });
      if (op === 'ax.hit_chain') return ok({ pid: 702, chain });
      return { ok: false, error: { code: 'unsupported', message: '' } };
    },
  };
  const workspace = new WorkspaceWatch(helper);
  const source = new SurfaceSource({
    helper, workspace,
    link, cursor: () => cursor, ownPids: () => [77],
    windowScene: async (seq, scene) => {
      scenes.push({ seq, scene });
      if (posts) await new Promise<void>((r) => posts!.push(r));
      const r = scene === null ? {} : decide(scene);
      return typeof r === 'number' ? { status: r, body: null } : { status: 200, body: { ...restDecision, ...r, seq } };
    },
    pointerDown: () => false, press: () => press, systemPaused: () => paused,
    helperY: o.helperY ?? appKitY,
    now: () => clock,
    every: (_ms, fn) => { fire = fn; return () => { fire = null; }; },
    log: (line) => { logs.push(line); },
  });
  const hello = () => emit({ kind: 'hello', hello: { v: 1, type: 'hello', role: 'avatar', pid: 4100, capabilities: [] } as never });
  const message = (m: Record<string, unknown>) => emit({ kind: 'message', message: { v: 1, ...m } as never });
  const step = async (ms: number) => { clock += ms; fire?.(); await settle(20); };
  const ops = () => requests.map(([op]) => op);
  return { source, workspace, sent, requests, ops, link, logs, refused, press: (p: typeof press) => { press = p; },
    hold: (op: string) => { held.set(op, []); },
    release: async (op: string) => { const waiting = held.get(op)!; held.delete(op); for (const done of waiting) done(); await settle(20); }, pause: () => { paused = true; }, hello, message, step, emit, scenes, setWindows: (l: W[]) => { windowList = l; },
    /** The windows change and the next attention sample shows it, as the front window's AX geometry notification brings. */
    moved: (l: W[]) => {
      windowList = l;
      const w = l[0];
      source.sampled({ front: w ? { pid: w.pid ?? 702, windowId: w.id } : null,
        frontBounds: w ? { x: w.x, y: w.y, width: w.w, height: w.h } : null } as AttentionSample, true);
    }, setChain: (c: Record<string, unknown>[]) => { chain = c; }, setCursor: (p: { x: number; y: number }) => { cursor = p; },
    clear: () => { sent.length = 0; requests.length = 0; }, decide: (d: Decide) => { decide = d; },
    holdPosts: () => { posts = []; }, answer: async () => { posts!.shift()!(); await settle(20); },
    pose: () => sent.filter((m) => m.type === 'window_play').at(-1)?.pose };
}

/** Fullscreen play with her body at global (300..400, 450..730). */
function playing(s: ReturnType<typeof setup>) {
  s.source.helper(true);
  s.hello();
  s.message({ type: 'window_frame', display_id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 } });
  s.message({ type: 'hit_capsules', space: 'global', capsules: [{ a: [350, 500], b: [350, 680], r: 50 }] });
}

test('a reply\'s mask ids follow the window\'s frame on later reads; a drag shows her at once', async () => {
  const s = setup();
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

test('the mark macOS puts on a window that is being shared does not hide that window from her', async () => {
  const s = setup();
  playing(s);
  s.moved([{ id: 901, x: 206, y: 106, w: 66, h: 20 }, { id: 640, x: 200, y: 100, w: 900, h: 700 }]);
  await s.step(200);
  const front = s.scenes.at(-1)?.scene?.front;
  assert.equal(front?.window_id, 640);
  assert.equal(front?.fraction, 1);
});

test('a hung scene post: without a reply for 1 s she is shown unmasked, and the next reply applies again', async () => {
  const s = setup();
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

test('y-down helper (Windows): scene geometry stays in helper pixels and a push goes out 0.2 s after its reply', async () => {
  const s = setup({ helperY });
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
  assert.deepEqual([scene?.y_down, scene?.main_height, scene?.body, scene?.windows[0]?.frame], [true, 900, { x: 300, y: 450, w: 100, h: 280 }, { x: 342, y: 120, w: 600, h: 600 }]);
  assert.deepEqual(scene?.screens, [{ display_id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 } }]);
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

test('Windows: with a helperY that keeps the y, the probe point and the pass_through rect stay in the helper\'s pixels', async () => {
  const s = setup({ helperY });
  s.source.helper(true);
  s.hello();
  s.message({ type: 'window_frame', frame: { x: 100, y: 100, w: 400, h: 600 } });
  s.message({ type: 'hit_capsules', space: 'window', capsules: [{ a: [200, 100], b: [200, 400], r: 60 }] });
  s.setChain([{ role: 'AXButton', subrole: null, frame: { x: 240, y: 370, width: 120, height: 30 } }]);
  s.setCursor({ x: 300, y: 505 });
  await s.step(17);
  assert.deepEqual(s.requests.find(([op]) => op === 'ax.hit_chain')?.[1], { point: { x: 300, y: 505 }, exclude_pids: [77, 4100] });
  assert.deepEqual(s.sent.filter((m) => m.type === 'pass_through'), [{ type: 'pass_through', rects: [{ x: 240, y: 370, w: 120, h: 30 }] }]);
});

test('Windows: the frame her bust stands in reaches past her capsules, and the scene has all of it on the desktop', async () => {
  const s = setup({ helperY });
  s.source.helper(true);
  s.hello();
  s.message({ type: 'window_frame', display_id: 1, frame: { x: 100, y: 100, w: 400, h: 600 } });
  s.message({ type: 'hit_capsules', space: 'window', capsules: [{ a: [200, 100], b: [200, 400], r: 60 }], visual: [50, 20, 300, 500] });
  await s.step(200);
  const scene = s.scenes.at(-1)?.scene;
  assert.deepEqual([scene?.body, scene?.visual], [{ x: 240, y: 140, w: 120, h: 420 }, { x: 150, y: 120, w: 300, h: 500 }]);
});

test('Windows: she names the window she is on and follows it by herself; agentd still hears what covers her there', async () => {
  const s = setup({ helperY });
  s.setWindows([{ id: 641, x: 300, y: 450, w: 100, h: 140 }, { id: 640, x: 200, y: 730, w: 900, h: 100 }]);
  playing(s);
  await s.step(200);
  s.source.track({ kind: 'attach', trackId: '640.1', windowId: 640 });
  s.clear();
  for (let i = 0; i < 60; i += 1) await s.step(1000 / 60);
  assert.deepEqual([s.scenes.at(-1)?.scene?.her, s.scenes.at(-1)?.scene?.attached_visible], ['attached', 0.5]);
  assert.ok(s.ops().filter((op) => op === 'windows.list').length <= 6, 'no read for each frame');
  assert.equal(s.sent.some((m) => m.type === 'surface'), false);
  s.source.track({ kind: 'attach', trackId: null, windowId: null });
  await s.step(300);
  assert.equal(s.scenes.at(-1)?.scene?.her, 'free');
});

test('the window she sits on is read at 30 Hz while it keeps still and at every tick while it moves', async () => {
  const s = setup();
  playing(s);
  await s.step(17);
  s.source.track({ kind: 'track', trackId: 'a', windowId: 640, generation: null });
  await s.step(17);
  s.source.track({ kind: 'attach', trackId: 'a', windowId: 640 });
  await s.step(17);
  const reads = async (move: number) => {
    s.clear();
    for (let i = 0; i < 60; i += 1) {
      s.setWindows([{ id: 640, x: 200 + i * move, y: 120, w: 900, h: 600 }]);
      await s.step(17);
    }
    return s.ops().filter((op) => op === 'windows.list').length;
  };
  assert.equal(await reads(0), 30);
  const moving = await reads(3);
  assert.ok(moving >= 59, `${moving} reads`);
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

test('while she is hidden or the system is paused, the windows on the screen are not listed', async () => {
  for (const away of [(s: ReturnType<typeof setup>) => { s.link.hidden = true; }, (s: ReturnType<typeof setup>) => s.pause()]) {
    const s = setup();
    playing(s);
    await s.step(17);
    assert.ok(s.ops().includes('windows.list'));
    s.clear();
    away(s);
    s.moved([{ id: 640, x: 260, y: 100, w: 900, h: 700 }]);
    await s.step(1000);
    assert.equal(s.ops().includes('windows.list'), false);
  }
});

test('a scene tells how fast a window moves sideways: 0 for one that grows, jumps once or came to rest', async () => {
  const s = setup();
  s.setWindows([{ id: 640, x: 420, y: 100, w: 300, h: 700 }]);
  playing(s);
  await s.step(200);
  const told = () => s.scenes.at(-1)?.scene?.windows[0]?.vx;
  const run = async (frames: Partial<W>[]) => {
    for (const f of frames) { s.moved([{ id: 640, x: 420, y: 100, w: 300, h: 700, ...f }]); await s.step(34); await s.step(34); }
  };
  assert.equal(told(), 0);
  await run([{ x: 400 }, { x: 380 }, { x: 360 }, { x: 340 }]);
  assert.equal(told(), -300, '20 points in 68 ms');
  await s.step(300);
  assert.equal(told(), 0, 'at rest');
  await run([{ x: 340, w: 380 }, { x: 320, w: 400 }, { x: 300, w: 420 }, { x: 280, w: 440 }]);
  assert.equal(told(), 0, 'only its left side moves');
  await s.step(300);
  await run([{ x: 400 }]);
  await s.step(100);
  assert.equal(told(), 0, 'one jump');
});

test('a jump that is put right by a small step back is no movement', () => {
  const speeds = new WindowSpeeds();
  for (const [t, x] of [[0, 0], [0.05, 470], [0.1, 468]] as const) {
    speeds.read([{ window_id: 640, generation: 1, frame: { x, y: 0, w: 300, h: 700 } } as SurfaceWindow], t);
  }
  assert.deepEqual([...speeds.at(0.1)], []);
});

test('a window that comes at her fast is in the scene before it is near her, and agentd\'s hit goes to the renderer once', async () => {
  const s = setup();
  s.decide((scene) => (scene.windows[0] ? { hit: { window_id: 640, from: 'right', fast: true } } : {}));
  s.setWindows([{ id: 640, x: 700, y: 100, w: 300, h: 700 }]);
  playing(s);
  await s.step(200);
  assert.deepEqual(s.scenes.at(-1)?.scene?.windows, []);
  for (const x of [660, 620, 580, 540]) { s.moved([{ id: 640, x, y: 100, w: 300, h: 700 }]); await s.step(34); }
  const near = s.scenes.map((p) => p.scene?.windows[0]).find((w) => w);
  assert.ok(near && near.frame.x > 470, `she hears of it at ${near?.frame.x}`);
  const hits = s.sent.filter((m) => m.type === 'window_hit');
  const replies = s.scenes.filter((p) => p.scene?.windows.length).length;
  assert.deepEqual([hits.length, hits[0]?.hit], [replies, { window_id: 640, from: 'right', fast: true }], 'one for each reply that holds one');
});

test('a windows or screens reply asked for before the displays or the Space changed is not used', async () => {
  for (const [op, reason] of [['windows.list', 'space'], ['screens.list', 'screens'], ['windows.list', 'screens']] as const) {
    const s = setup();
    playing(s);
    s.setWindows([{ id: 640, x: 200, y: 100, w: 900, h: 700 }]);
    s.hold(op);
    await s.step(17);
    s.setWindows([{ id: 641, x: 240, y: 100, w: 900, h: 700 }]);
    s.workspace.event('workspace.changed', { reason });
    await s.release(op);
    await s.step(17);
    await s.step(300);
    const seen = new Set(s.scenes.flatMap((p) => p.scene?.windows.map((w) => w.window_id) ?? []));
    assert.deepEqual([...seen], [641], `${op} ${reason}`);
    const lists = s.ops().filter((x) => x === op).length;
    assert.ok(lists >= 2, `${op} is asked for again`);
  }
});

test('an element found under the pointer before the displays changed is not let through', async () => {
  const s = setup();
  s.setChain([{ role: 'AXButton', subrole: null, frame: { x: 330, y: 300, width: 40, height: 30 } }]);
  playing(s);
  await s.step(17);
  s.setCursor({ x: 350, y: 580 });
  s.hold('ax.hit_chain');
  await s.step(17);
  assert.ok(s.ops().includes('ax.hit_chain'));
  s.workspace.event('workspace.changed', { reason: 'screens' });
  await s.release('ax.hit_chain');
  assert.deepEqual(s.sent.filter((m) => m.type === 'pass_through'), []);
});

test('a press on a window\'s title bar is a drag only once that window has moved', async () => {
  const s = setup();
  const back = { id: 640, x: 420, y: 100, w: 400, h: 400 }, other = { id: 641, x: 900, y: 500, w: 300, h: 300 };
  s.setWindows([other, back]);
  playing(s);
  await s.step(200);
  s.press({ x: 500, y: 790 });
  s.moved([back, other]);
  for (let i = 0; i < 30; i += 1) await s.step(17);
  assert.ok(s.scenes.some((p) => p.scene?.windows.some((w) => w.window_id === 640 && w.order === 0)), 'the press brought it to the front');
  assert.equal(s.scenes.some((p) => p.scene?.window_drag), false, 'raised only');
  s.moved([{ ...back, x: 440 }, other]);
  for (let i = 0; i < 30; i += 1) await s.step(17);
  assert.equal(s.scenes.at(-1)?.scene?.window_drag, true);
});

test('a reply to a scene from before the character changed moves nothing', async () => {
  const s = setup();
  s.setWindows([{ id: 640, x: 200, y: 100, w: 900, h: 700 }]);
  playing(s);
  await s.step(200);
  s.decide(() => ({ mask: [640], why: 'behind', hit: { window_id: 640, from: 'right', fast: true } }));
  s.holdPosts();
  s.scenes.length = 0;
  s.moved([{ id: 640, x: 210, y: 100, w: 900, h: 700 }]);
  await s.step(300);
  s.message({ type: 'character_changed' });
  await s.step(17);
  await s.step(300);
  assert.equal(s.scenes.length, 1);
  await s.answer();
  assert.deepEqual(s.sent.filter((m) => m.type === 'window_play' || m.type === 'window_hit'), []);
  await s.answer();
  await s.answer();
  assert.deepEqual(s.scenes.map((p) => p.scene !== null), [true, false, true]);
  assert.equal(s.pose()?.rects.length, 1, 'the reply to the new character\'s own scene counts');
});

test('resets while agentd is slow leave one null scene and the newest scene to post', async () => {
  const s = setup();
  playing(s);
  await s.step(200);
  s.holdPosts();
  s.scenes.length = 0;
  s.moved([{ id: 640, x: 210, y: 120, w: 900, h: 600 }]);
  await s.step(300);
  for (let i = 0; i < 4; i += 1) {
    s.message({ type: 'character_changed' });
    await s.step(17);
    await s.step(300);
  }
  for (let i = 0; i < 3; i += 1) await s.answer();
  assert.deepEqual(s.scenes.map((p) => p.scene !== null), [true, false, true]);
});

test('while the system is paused the element under the pointer is not asked for', async () => {
  const s = setup();
  playing(s);
  await s.step(17);
  s.pause();
  s.setCursor({ x: 350, y: 580 });
  s.clear();
  await s.step(1000);
  assert.deepEqual(s.ops(), []);
});

test('a helper op that keeps failing is logged once, whatever the other ops answer', async () => {
  const s = setup();
  s.refused.add('windows.list');
  playing(s);
  for (let i = 0; i < 4; i += 1) {
    s.source.sampled({ front: { pid: i } } as AttentionSample, true);
    await s.step(600);
  }
  assert.ok(s.ops().filter((op) => op === 'screens.list').length > 1);
  assert.deepEqual(s.logs.filter((l) => l.includes('windows.list')), ['SURFACES windows.list failed code=timeout']);
});
