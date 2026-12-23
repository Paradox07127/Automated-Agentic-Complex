// FrameHub's live motion (src/main/stream/frames.ts) with a fake helper and media page: what a followed display's picture is
// painted over while our own windows move, and that no picture is read while observation is paused or the screen locked.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseBlacklist, type AttentionSample, type Rect } from '../src/common/attention.ts';
import type { MotionRequest, Part } from '../src/common/capture.ts';
import { FrameHub } from '../src/main/stream/frames.ts';
import { LiveFollow } from '../src/main/stream/follow.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { FakeLiveSocket } from './fake-live-socket.ts';

const left = { x: -1280, y: 100, width: 1280, height: 800 };
const right = { x: 0, y: 0, width: 1920, height: 1080 };
const WHOLE: Part = [0, 0, 1, 1];
const OWN = 271;

/** A hub following display `two` (`right`); `place(n)` is where our own window is at the n-th window list, null for none. */
function fixture(place: (n: number) => Rect | null) {
  const motions: MotionRequest[] = [], followed: (string | null)[] = [];
  const h = { lists: 0, paused: false, onList: () => {},
    front: { front: { windowId: 42, pid: 10, bundleId: 'editor' }, locked: false, asleep: false } as AttentionSample };
  const hub = new FrameHub({
    reader: {
      async sources(_ids, _fps, _owner, motion) { followed.push(motion); },
      async read() { return null; },
      async motion(req) { motions.push(req); return { jpeg: new Uint8Array([motions.length]), at: Date.now(), time: motions.length }; },
      dispose: () => {},
    },
    cursorScreen: () => right,
    displays: async () => [],
    screens: async () => [{ id: 'one', bounds: left }, { id: 'two', bounds: right }],
    helper: { request: async (op: string): Promise<FakeAnswer> => {
      if (op !== 'windows.list') throw new Error(`unexpected op ${op}`);
      const bounds = place(++h.lists);
      h.onList();
      return { ok: true, result: { windows: bounds ? [{ pid: OWN, window_id: 5, app_id: 'own', app_name: 'Own', bounds, alpha: 1 }] : [] } };
    } },
    ownPids: () => [process.pid, OWN], drawing: () => null, avatar: () => null, uncaptured: () => [], avatarExcluded: () => false,
    panelBounds: () => null, panelFocused: () => false, paused: () => h.paused, blacklist: () => parseBlacklist({ mode: 'deny' }),
    front: () => h.front,
  });
  return { hub, h, motions, followed };
}

test('our window moving on another display than the followed one asks for no picture again', async () => {
  const { hub, motions } = fixture(n => n <= 6 ? { ...left, x: left.x + 40 * n, width: 300, height: 200 } : null);
  await hub.startMotion('pose', 'two');
  await hub.motionFrame('pose', WHOLE);
  assert.deepEqual(motions.map(m => m.masks), [[]]);
});

test('our window going back and forth on the followed display is painted over at both places, and nothing else is', async () => {
  const a = { x: 100, y: 100, width: 300, height: 200 }, b = { x: 140, y: 100, width: 300, height: 200 };
  const { hub, motions } = fixture(n => n > 40 ? a : n % 2 ? a : b);
  await hub.startMotion('pose', 'two');
  await hub.motionFrame('pose', WHOLE);
  assert.deepEqual(motions.map(m => m.masks), [[a], [b], [b, a]]);
});

test('our window moving across the followed display without rest ends the picture instead of reading on', async () => {
  const { hub, motions } = fixture(n => n > 40 ? null : { x: 100 + 40 * n, y: 100, width: 300, height: 200 });
  await hub.startMotion('pose', 'two');
  await assert.rejects(hub.motionFrame('pose', WHOLE), /motion_unsettled/);
  assert.ok(motions.length < 10, `${motions.length} pictures read`);
});

test('a live follow sends no picture while our window moves on without rest, and sends the next once it rests, painted over', async () => {
  const rest = { x: 900, y: 100, width: 300, height: 200 };
  const { hub, motions } = fixture(n => n > 8 ? rest : { x: 100 + 40 * n, y: 100, width: 300, height: 200 });
  await hub.startMotion('pose', 'two');
  const socket = new FakeLiveSocket();
  let ended = false;
  const follow = new LiveFollow({ socket: socket as unknown as WebSocket, frame: part => hub.motionFrame('pose', part),
    deliver: () => true, ended: () => { ended = true; } }, {});
  socket.open();
  for (let i = 0; i < 1000 && !ended && socket.said.length < 2; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(ended, false, 'the follow goes on');
  assert.equal(socket.said.length, 2, 'the options, then one picture');
  assert.ok(motions.length > 5, `${motions.length} pictures read`);
  const sent = socket.said[1] as Buffer;
  assert.equal(sent.at(-1), motions.length, 'the picture sent is the last one read');
  assert.ok(motions.at(-1)!.masks.some(m => JSON.stringify(m) === JSON.stringify(rest)), 'painted over where the window rests');
  follow.end('done');
});

test('pausing while the window list is read leaves the next picture unread; a locked screen starts no motion', async () => {
  const paused = fixture(() => null);
  await paused.hub.startMotion('pose', 'two');
  paused.h.onList = () => { paused.h.paused = true; };
  await assert.rejects(paused.hub.motionFrame('pose', WHOLE));
  assert.equal(paused.motions.length, 0);
  for (const state of [{ locked: true }, { asleep: true }]) {
    const locked = fixture(() => null);
    locked.h.front = { ...locked.h.front, ...state };
    await assert.rejects(locked.hub.startMotion('pose', 'two'), JSON.stringify(state));
    assert.deepEqual(locked.followed, [], JSON.stringify(state));
  }
  const open = fixture(() => null);
  await open.hub.startMotion('pose', 'two');
  assert.deepEqual(open.followed, ['two']);
  await open.hub.motionFrame('pose', WHOLE);
  assert.equal(open.motions.length, 1);
});
