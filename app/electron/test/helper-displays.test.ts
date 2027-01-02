import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { VideoPicture } from '../src/common/capture.ts';
import { HelperDisplays } from '../src/main/stream/helper-displays.ts';
import { settle } from './wait.ts';

const main = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, points: 1512 };
const side = { id: 3, bounds: { x: 1512, y: 0, width: 1920, height: 1080 }, points: 1920 };

function fixture() {
  const h = { starts: [] as Record<string, unknown>[], active: false, pushed: [] as [string, VideoPicture | null][],
    sources: async () => {}, draw: async () => {}, start: async () => {}, deafStops: 0,
    answer: { ok: true, result: {} } as { ok: boolean; result?: object; error?: { code: string } } };
  const displays = new HelperDisplays({
    page: {
      sources: () => h.sources(),
      async read() { return null; },
      async motion() { throw new Error('unused'); },
      async push(id, frame) { h.pushed.push([id, frame]); if (frame) await h.draw(); },
      changed: null,
      dispose() {},
    },
    helper: { async request(op, params) {
      if (op === 'desktop.start') { h.starts.push(params!); h.active = h.answer.ok; await h.start(); }
      if (op === 'desktop.stop' && h.deafStops-- > 0) return { ok: false, error: { code: 'helper_timeout' } } as never;
      if (op === 'desktop.stop') h.active = false;
      return h.answer as never;
    } },
    screens: () => [main, side],
    log: () => {},
  });
  const video = (display: number, excluded: number[]) => displays.event('desktop.video',
    { seq: 1, display_id: display, width: 16, height: 10, captured_at: 1797325200, excluded, avc: 'AAAA' });
  /** Asks for window `id` alone to be left out, as the frame hub does on each read. */
  const leftOut = (id: number) => displays.uncaptured([id], []).includes(id);
  leftOut(700);
  return { displays, h, video, leftOut };
}

test('the desktop is shared from the helper with her window left out, once each display has a picture', async () => {
  const { displays, h, video, leftOut } = fixture();
  const tiles = await displays.displays();
  assert.deepEqual(tiles, [{ ...main, id: 'display:1' }, { ...side, id: 'display:3' }]);
  let opened = false;
  const opening = displays.sources(['display:1', 'display:3', 'screen:9:0'], 30, -1, null).then(() => { opened = true; });
  await settle();
  assert.deepEqual(h.starts, [{ displays: [1, 3], exclude: [700], max_fps: 30 }]);
  assert.equal(leftOut(700), false);
  video(1, [700]);
  await settle();
  assert.equal(opened, false, 'a display without a picture is not open yet');
  assert.equal(leftOut(700), false, 'a display whose picture may still hold her is masked');
  video(3, [700]);
  await opening;
  assert.deepEqual(h.pushed.map(([id, frame]) => [id, frame?.avc]), [['display:1', 'AAAA'], ['display:3', 'AAAA']]);
  assert.equal(leftOut(700), true);
});

test('a picture that still holds her, or a new window of hers, is masked until a capture leaves it out', async () => {
  const { displays, h, video, leftOut } = fixture();
  const opening = displays.sources(['display:1'], 30, -1, null);
  await settle();
  video(1, []);
  await opening;
  assert.equal(leftOut(700), false, 'the helper did not find her window');
  video(1, [700]);
  await settle();
  assert.equal(leftOut(700), true);
  assert.equal(leftOut(812), false);
  await settle();
  assert.deepEqual(h.starts.at(-1), { displays: [1], exclude: [812], max_fps: 30 });
  assert.equal(leftOut(812), false, 'the picture on the page still leaves out only the old window');
  video(1, [812]);
  await settle();
  assert.equal(leftOut(812), true);
});

test('a display capture that ends, or a refused start, fails the share instead of keeping an old picture', async () => {
  const { displays, h, video, leftOut } = fixture();
  const opening = displays.sources(['display:1'], 30, -1, null);
  await settle();
  video(1, [700]);
  await opening;
  displays.event('desktop.ended', { display_id: 1 });
  await settle();
  assert.deepEqual(h.pushed.at(-1), ['display:1', null]);
  assert.equal(leftOut(700), false);
  h.answer = { ok: false, error: { code: 'permission_denied' } };
  await assert.rejects(displays.sources(['display:1'], 30, -1, null), /permission_denied/);
  displays.dispose();
  assert.equal(h.active, false);
});

test('stopping sharing releases the desktop even if the remaining motion source fails to load', async () => {
  const { displays, h, video } = fixture();
  const opening = displays.sources(['display:1'], 30, 1, 'window:42');
  await settle();
  video(1, []);
  await opening;
  h.sources = async () => { throw new Error('no_frames'); };
  await assert.rejects(displays.sources([], 30, null, 'window:42'), /no_frames/);
  video(1, []);
  assert.deepEqual([h.active, h.pushed.length], [false, 1]);
});

test('a stop the helper gave up on is asked again until the capture has ended, before the next share', async () => {
  const { displays, h, video } = fixture();
  const opening = displays.sources(['display:1'], 30, 1, null);
  await settle();
  video(1, []);
  await opening;
  h.deafStops = 1;
  displays.stopDesktop();
  await settle();
  assert.equal(h.active, false);
  displays.dispose();
});

test('a media page that opens after disposal cannot restart desktop capture', async () => {
  const { displays, h, video } = fixture();
  const opening = displays.sources(['display:1'], 30, 1, null).catch(() => {});
  displays.dispose();
  await settle();
  video(1, []);
  await opening;
  assert.deepEqual([h.active, h.pushed], [false, []]);
});

test('a late picture or failure cannot unmask or stop a new share of the same display', async () => {
  for (const fails of [false, true]) {
    const { displays, h, video, leftOut } = fixture(), old = Promise.withResolvers<void>();
    h.draw = () => old.promise;
    const opening = displays.sources(['display:1'], 30, 1, null).catch(() => {});
    await settle();
    video(1, [700]);
    displays.dispose();
    await opening;
    h.draw = async () => {};
    const ready = displays.sources(['display:1'], 30, 2, null).then(() => true, () => false);
    await settle();
    if (fails) old.reject(new Error('stream_ended'));
    else old.resolve();
    await settle();
    const masked = !leftOut(700);
    video(1, []);
    assert.deepEqual([masked, await ready, h.active], [true, true, true]);
    displays.dispose();
  }
});

test('a missing or undecodable first picture closes every display', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const lost of [false, true]) {
    const { displays, h, video } = fixture();
    const closed = assert.rejects(displays.sources(['display:1', 'display:3'], 30, 1, null), /capture_failed/);
    await settle();
    video(1, []);
    await settle();
    if (lost) {
      h.draw = async () => { throw new Error('no_picture'); };
      video(3, []);
    } else t.mock.timers.tick(6000);
    await closed;
    assert.equal(h.active, false);
  }
});

test('a capture started again before its first picture fails the first share instead of leaving it waiting', async () => {
  const { displays, h, video, leftOut } = fixture();
  const started = performance.now();
  const first = displays.sources(['display:1'], 30, -1, null).then(() => null, (error: Error) => error);
  await settle();
  const second = displays.sources(['display:1'], 15, -1, null);
  await settle();
  assert.equal(h.starts.length, 2);
  assert.match((await first)?.message ?? '', /capture_failed/);
  assert.ok(performance.now() - started < 1000);
  video(1, [700]);
  await second;
  assert.equal(leftOut(700), true);
});

test('refused windows are left out with hers, and only those every picture leaves out go unmasked', async () => {
  const { displays, h, video } = fixture(), uncaptured = (ids: number[]) => displays.uncaptured(ids, []);
  const opening = displays.sources(['display:1', 'display:3'], 30, -1, null);
  await settle();
  video(1, [700]);
  video(3, [700]);
  await opening;
  assert.deepEqual(uncaptured([700, 45, 44]), [700]);
  await settle();
  assert.deepEqual(h.starts.at(-1), { displays: [1, 3], exclude: [44, 45, 700], max_fps: 30 });
  video(1, [44, 45, 700]);
  await settle();
  assert.deepEqual(uncaptured([700, 45, 44]), [700], 'display 3 still shows the refused windows');
  video(3, [44, 700]);
  await settle();
  assert.deepEqual(uncaptured([700, 45, 44]), [700, 44]);
});

test('a window of hers that closes moves no capture; one that may show again does', async () => {
  const { displays, h, video } = fixture();
  displays.uncaptured([700, 45], []);
  const opening = displays.sources(['display:1'], 10, -1, null);
  await settle();
  video(1, [45, 700]);
  await opening;
  assert.deepEqual(displays.uncaptured([700], [42]), [700]);
  await settle();
  assert.equal(h.starts.length, 1);
  displays.uncaptured([700], [42, 45]);
  await settle();
  assert.deepEqual(h.starts.at(-1), { displays: [1], exclude: [700], max_fps: 10 });
});

test('the last picture is the screen as it is only while the capture moves nowhere and no newer picture is on its way', async () => {
  const { displays, h, video } = fixture();
  const opening = displays.sources(['display:1'], 10, -1, null);
  assert.equal(displays.steady(), Infinity);
  await settle();
  video(1, [700]);
  await opening;
  const first = displays.steady();
  assert.ok(first <= Date.now());
  const drawn = Promise.withResolvers<void>();
  h.draw = () => drawn.promise;
  video(1, [700]);
  assert.equal(displays.steady(), Infinity);
  drawn.resolve();
  await settle();
  assert.equal(displays.steady(), first);
  const moved = Promise.withResolvers<void>();
  h.start = () => moved.promise;
  displays.uncaptured([700, 45], []);
  assert.equal(displays.steady(), Infinity);
  moved.resolve();
  await settle();
  assert.ok(displays.steady() >= first && displays.steady() <= Date.now());
});

test('refresh asks the helper for a fresh picture even when exclusions did not change, and waits while no capture is ready', async () => {
  const { displays, h, video } = fixture();
  displays.refresh();
  assert.equal(h.starts.length, 0);
  const opening = displays.sources(['display:1'], 10, -1, null);
  await settle();
  displays.refresh();
  assert.equal(h.starts.length, 1, 'before the first picture arrives, no second start replaces the open wait');
  video(1, [700]);
  await opening;
  const moved = Promise.withResolvers<void>();
  h.start = () => moved.promise;
  displays.refresh();
  assert.equal(displays.steady(), Infinity);
  assert.deepEqual(h.starts, [
    { displays: [1], exclude: [700], max_fps: 10 },
    { displays: [1], exclude: [700], max_fps: 10 },
  ]);
  moved.resolve();
  await settle();
  assert.ok(displays.steady() <= Date.now());
});
