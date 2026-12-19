import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverFor, noteCover, pushTo, type Cover, type VideoPicture } from '../src/common/capture.ts';

const frame: VideoPicture = { avc: 'AAAA', width: 16, height: 10, at: 200, change: 1 };
const r = (x: number) => ({ x, y: 0, width: 10, height: 10 });

/** A purpose drawn under mask `r(0)` and window `r(50)` since the start, then under mask `r(20)` and window `r(60)` from t=150. */
function moved(): Cover[] {
  const first = noteCover([], [r(0)], [r(50)], 100, 100);
  return noteCover(first, [r(20)], [r(60)], 150, 100);
}

test('a pushed picture captured before the masks last changed is not drawn under only the new masks', () => {
  const cover = coverFor(moved(), [100], 300);
  assert.ok(cover === null || (cover.masks.some(m => m.x === 0) && cover.allowed.some(a => a[0].x === 50)));
});

test('a pushed picture captured before the masks last changed is drawn with the old and the new masks covered', () => {
  const cover = coverFor(moved(), [100, undefined], 300);
  assert.ok(cover);
  assert.deepEqual(cover.masks, [r(0), r(20)]);
  assert.deepEqual(cover.allowed, [[r(50)], [r(60)]], 'only windows allowed both then and now show');
  assert.equal(cover.at, 100);
});

test('a still display keeps drawing after a mask change', () => {
  let history = moved();
  for (const now of [300, 400, 500]) {
    history = noteCover(history, [r(20)], [r(60)], now, 100);
    assert.ok(coverFor(history, [100], now), `drawn at ${now}`);
  }
});

test('a pushed picture captured after the masks last changed is drawn under the current masks only', () => {
  assert.deepEqual(coverFor(moved(), [200], 300), { at: 200, masks: [r(20)], allowed: [[r(60)]] });
  assert.deepEqual(coverFor(moved(), [undefined, 250, 200], 300), { at: 200, masks: [r(20)], allowed: [[r(60)]] });
  assert.deepEqual(coverFor(moved(), [undefined], 300), { at: 300, masks: [r(20)], allowed: [[r(60)]] });
});

test('a cover is forgotten once no drawable picture was captured under it', () => {
  const history = noteCover(moved(), [r(20)], [r(60)], 300, 200);
  assert.deepEqual(history.map(c => c.masks), [[r(20)]]);
});

test('a picture pushed to a missing or closed feed is refused, and ending a missing feed does nothing', async () => {
  await assert.rejects(pushTo(undefined, frame), /stream_ended/);
  await assert.rejects(pushTo({ open: () => true }, frame), /stream_ended/);
  const drawn: (VideoPicture | null)[] = [];
  const feed = (open: boolean) => ({ open: () => open, async push(f: VideoPicture | null) { drawn.push(f); } });
  await assert.rejects(pushTo(feed(false), frame), /stream_ended/);
  await pushTo(undefined, null);
  await pushTo(feed(true), frame);
  await pushTo(feed(false), null);
  assert.deepEqual(drawn, [frame, null]);
});
