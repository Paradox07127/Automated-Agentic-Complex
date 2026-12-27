// The media page (src/preload/capture.ts) over a fake ipcRenderer, Chromium's media and canvases: which masks a picture is
// painted under when what they hide moved after it was captured, and which tracks stay open. Nothing here captures the real screen.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { coverFor, type Mask, type MediaMessage, noteCover, type Picture } from '../src/common/capture.ts';

/** A track of the fake `getUserMedia`. */
class FakeTrack {
  stopped = false; muted = false;
  stop() { this.stopped = true; }
}
/** How the next `getUserMedia` of a source answers; each track it gave, by source. */
const media = { open: async (_id: string) => {}, tracks: [] as [string, FakeTrack][] };

/** Sends the media page one request; its reply is `[result, error]`. */
const mediaPage = (() => {
  let page: Promise<(request: MediaMessage) => Promise<unknown[]>> | undefined;
  return () => page ??= (async () => {
    const handlers: ((event: unknown, n: number, request: MediaMessage) => void)[] = [];
    const replies = new Map<number, (reply: unknown[]) => void>();
    (globalThis as Record<string, unknown>).__fakeElectron = { ipcRenderer: {
      on: (_: string, fn: (event: unknown, n: number, request: MediaMessage) => void) => handlers.push(fn),
      send: (_: string, n: number, ...reply: unknown[]) => replies.get(n)!(reply) } };
    registerHooks({ resolve: (specifier, context, next) => specifier === 'electron'
      ? { url: `data:text/javascript,${encodeURIComponent('export const ipcRenderer = globalThis.__fakeElectron.ipcRenderer;')}`, shortCircuit: true }
      : next(specifier, context) });
    const getUserMedia = async (c: { video: { mandatory: { chromeMediaSourceId: string } } }) => {
      const id = c.video.mandatory.chromeMediaSourceId, track = new FakeTrack();
      await media.open(id);
      media.tracks.push([id, track]);
      return { getTracks: () => [track], getVideoTracks: () => [track], get active() { return !track.stopped; } };
    };
    Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: { getUserMedia } }, configurable: true });
    const document = { createElement: () => ({ muted: false, playsInline: false, srcObject: null, videoWidth: 100, videoHeight: 100,
      readyState: 4, play: async () => {} }) };
    // Each encoded picture is the list of rectangles its last paint filled: the background, then the masks.
    class Canvas {
      width: number; height: number; fills: number[][] = [];
      constructor(width: number, height: number) { this.width = width; this.height = height; }
      getContext() {
        return { fillRect: (...r: number[]) => this.fills.push(r), beginPath() {}, rect() {}, clip() {}, save() {}, restore() {}, drawImage() {},
          getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }) };
      }
      async convertToBlob() {
        const fills = this.fills;
        this.fills = [];
        return new Blob([JSON.stringify(fills)]);
      }
    }
    class Reader {
      result: string | null = null; onload?: () => void; onerror?: () => void;
      readAsDataURL(blob: Blob) { void blob.text().then(text => { this.result = 'data:;base64,' + btoa(text); this.onload?.(); }); }
    }
    class Decoder {
      state = 'configured'; output: (frame: unknown) => void;
      constructor(init: { output: (frame: unknown) => void }) { this.output = init.output; }
      configure() {}
      decode() { this.output({ displayWidth: 100, displayHeight: 100, close() {} }); }
      flush() { return Promise.resolve(); }
      close() { this.state = 'closed'; }
    }
    Object.assign(globalThis, { window: { addEventListener() {} }, document, OffscreenCanvas: Canvas, FileReader: Reader, VideoDecoder: Decoder,
      EncodedVideoChunk: class {} });
    const { installCapture } = await import('../src/preload/capture.ts');
    installCapture();
    let n = 0;
    return (request: MediaMessage) => new Promise<unknown[]>(resolve => { replies.set(++n, resolve); handlers[0]({}, n, request); });
  })();
})();
/** The masks a picture was painted with, as fillRect's arguments. */
const fills = (picture: unknown) => (JSON.parse(atob((picture as Picture).data)) as number[][]).slice(1);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('a control crop of a pushed picture keeps the mask of a refused window that has moved off it since the last desktop picture', async () => {
  const ask = await mediaPage();
  const tile = { id: 'display:11', bounds: { x: 0, y: 0, width: 100, height: 100 } };
  const control = async () => {
    const [picture, error] = await ask({ tiles: [tile], crop: tile.bounds, masks: [], shown: [], side: 2560, purpose: 'control', generation: 11 });
    assert.equal(error, undefined);
    return fills(picture);
  };
  await ask({ ids: [tile.id], fps: 1, sharing: 11, motion: null });
  // The refused window lies over the target when the picture is taken and when the desktop draws it.
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now() - 1000, excluded: [] } });
  await ask({ tiles: [tile], crop: null, masks: [{ x: 10, y: 10, width: 20, height: 20 }], shown: [], side: 100, purpose: 'desktop', generation: 11, force: true });
  // It moves away; the control read comes before the desktop's next picture.
  assert.deepEqual(await control(), [[8, 8, 25, 25]], 'the picture still shows it where it was');
  await pause(5);
  await ask({ tiles: [tile], crop: null, masks: [], shown: [], side: 100, purpose: 'desktop', generation: 11, force: true });
  await pause(5);
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now(), excluded: [] } });
  assert.deepEqual(await control(), [], 'a picture taken after it left is cropped unmasked');
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test('a display track lags its capture: a picture drawn just after a refused window moved keeps its old place masked too, and only then', async () => {
  const ask = await mediaPage();
  const tile = { id: 'screen:12', bounds: { x: 0, y: 0, width: 100, height: 100 } };
  const desktop = async (masks: typeof tile.bounds[]) => {
    const [picture, error] = await ask({ tiles: [tile], crop: null, masks, shown: [], side: 100, purpose: 'desktop', generation: 12, force: true });
    assert.equal(error, undefined);
    return fills(picture);
  };
  await ask({ ids: [tile.id], fps: 60, sharing: 12, motion: null });
  // The desktop's masks of the test before are no longer in force for any picture.
  await pause(300);
  const was = { x: 10, y: 50, width: 10, height: 10 }, now = { x: 70, y: 50, width: 10, height: 10 };
  assert.deepEqual(await desktop([was]), [[8, 48, 15, 15]]);
  assert.deepEqual(await desktop([now]), [[8, 48, 15, 15], [68, 48, 15, 15]], 'the track still shows the window where it was');
  await pause(300);
  assert.deepEqual(await desktop([now]), [[68, 48, 15, 15]], 'once the track has caught up, only where it is now');
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test('a control crop of an older pushed picture keeps the masks the desktop drew it under', async () => {
  const ask = await mediaPage();
  const tile = { id: 'display:1', bounds: { x: 0, y: 0, width: 100, height: 100 } };
  const push = () => ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now(), excluded: [] } });
  const desktop = (masks: typeof tile.bounds[]) => ask({ tiles: [tile], crop: null, masks, shown: [], side: 100, purpose: 'desktop', generation: 0, force: true });
  await ask({ ids: [tile.id], fps: 1, sharing: 1, motion: null });
  // The picture comes after the masks of the test before.
  await push();
  await desktop([]);
  await pause(5);
  await push();
  await pause(5);
  const blocked = { x: 10, y: 10, width: 20, height: 20 }, moved = { x: 60, y: 10, width: 20, height: 20 };
  await desktop([blocked]);
  await desktop([moved]);
  const [control, error] = await ask({ tiles: [tile], crop: tile.bounds, masks: [], shown: [], side: 2560, purpose: 'control', generation: 0 });
  assert.equal(error, undefined);
  assert.deepEqual(fills(control), [[8, 8, 25, 25], [58, 8, 25, 25]], 'the picture predates both masks, so both cover it');
});

test("a control read between two desktop pictures leaves the desktop's own masks on the next pushed picture", async () => {
  const ask = await mediaPage();
  const tile = { id: 'display:2', bounds: { x: 0, y: 0, width: 100, height: 100 } };
  const desktop = (masks: typeof tile.bounds[]) => ask({ tiles: [tile], crop: null, masks, shown: [], side: 100, purpose: 'desktop', generation: 1, force: true });
  await ask({ ids: [tile.id], fps: 1, sharing: 2, motion: null });
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now() - 1000, excluded: [] } });
  const shown = { x: 20, y: 50, width: 10, height: 10 }, moved = { x: 70, y: 50, width: 10, height: 10 };
  await desktop([shown]);
  await ask({ tiles: [tile], crop: tile.bounds, masks: [], shown: [], side: 2560, purpose: 'control', generation: 1 });
  // A picture taken after that read and before the window moved shows it where it was.
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now(), excluded: [] } });
  await pause(5);
  assert.deepEqual(fills((await desktop([moved]))[0]), [[18, 48, 15, 15], [68, 48, 15, 15]], 'both places stay covered');
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now(), excluded: [] } });
  assert.deepEqual(fills((await desktop([moved]))[0]), [[68, 48, 15, 15]], 'a picture taken after the move keeps only its mask');
});

test('a picture that leaves a window out is not covered where that window was, and a window it shows still is', async () => {
  const ask = await mediaPage();
  const tile = { id: 'display:4', bounds: { x: 0, y: 0, width: 100, height: 100 } };
  const push = (at: number, excluded: number[]) => ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at, excluded } });
  const desktop = async (masks: Mask[], shown: number[] = []) =>
    fills((await ask({ tiles: [tile], crop: null, masks, shown, side: 100, purpose: 'desktop', generation: 4, force: true }))[0]);
  await ask({ ids: [tile.id], fps: 1, sharing: 4, motion: null });
  // The pictures come after the masks of the test before.
  await push(Date.now(), []);
  await desktop([]);
  await pause(5);
  const taken = Date.now(), hers = { ...tile.bounds, windowId: 7 }, refused = { x: 10, y: 10, width: 20, height: 20, windowId: 8 };
  await push(taken, []);
  await pause(5);
  assert.deepEqual(await desktop([hers, refused]), [[-2, -2, 105, 105], [8, 8, 25, 25]]);
  // Taken before the masks changed, as every picture of a still screen is.
  await push(taken + 1, [7]);
  assert.deepEqual(await desktop([]), [[8, 8, 25, 25]]);
  assert.deepEqual(await desktop([], [7]), [[-2, -2, 105, 105], [8, 8, 25, 25]], 'a window that may show now is not in this picture: what was under it stays covered');
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test('a display track that opens after a later request is stopped and never drawn from', async () => {
  const ask = await mediaPage();
  media.tracks = [];
  const slow = Promise.withResolvers<void>();
  media.open = () => slow.promise;
  const first = ask({ ids: ['screen:1'], fps: 1, sharing: 3, motion: null });
  assert.deepEqual(await ask({ ids: [], fps: 1, sharing: 3, motion: null }), [undefined]);
  slow.resolve();
  assert.equal((await first)[1], 'capture_failed');
  assert.equal(media.tracks[0][1].stopped, true);
  media.open = async () => {};
  assert.deepEqual(await ask({ ids: ['screen:1'], fps: 1, sharing: 3, motion: null }), [undefined]);
  assert.equal(media.tracks[1][1].stopped, false, 'a request still waited for keeps its track');
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test('a window shows only where it was allowed both when the picture was taken and now', () => {
  const at = (x: number) => ({ x, y: 0, width: 10, height: 10 });
  const history = noteCover(noteCover([], [], [at(50)], 100, 100), [], [at(60)], 150, 100);
  assert.deepEqual(coverFor(history, [100], 300).allowed, [[at(50)], [at(60)]]);
  assert.deepEqual(coverFor(history, [200], 300).allowed, [[at(60)]]);
});
