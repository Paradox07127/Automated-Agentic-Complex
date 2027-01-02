// The media page (src/preload/capture.ts) over a fake ipcRenderer, Chromium's media and canvases: which masks a picture is
// painted under when what they hide moved after it was captured, how large it is, and which tracks stay open. Nothing here captures the real screen.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { coverFor, MEDIA_CHANGED, type Mask, type MediaMessage, noteCover, type Picture } from '../src/common/capture.ts';

/** A track of the fake `getUserMedia`. */
class FakeTrack {
  stopped = false; muted = false;
  stop() { this.stopped = true; }
}
/** How the next `getUserMedia` of a source answers; each track it gave, by source; the size of the next pushed picture; whether pictures
 *  differ, how often the page told of a change, and who waits for the next frame of a track. */
const media = { open: async (_id: string) => {}, tracks: [] as [string, FakeTrack][], pushed: { width: 100, height: 100 }, differs: false as boolean | ((x: number, y: number, width: number) => boolean), told: 0, surfaces: 0, waiting: [] as (() => void)[] };

// Electron's Chromium has it; Node 24, which runs the tests on Windows, has not.
Uint8Array.fromBase64 ??= text => Uint8Array.from(Buffer.from(text, 'base64'));

/** Sends the media page one request; its reply is `[result, error]`. */
const mediaPage = (() => {
  let page: Promise<(request: MediaMessage) => Promise<unknown[]>> | undefined;
  return () => page ??= (async () => {
    const handlers: ((event: unknown, n: number, request: MediaMessage) => void)[] = [];
    const replies = new Map<number, (reply: unknown[]) => void>();
    (globalThis as Record<string, unknown>).__fakeElectron = { ipcRenderer: {
      on: (_: string, fn: (event: unknown, n: number, request: MediaMessage) => void) => handlers.push(fn),
      send: (channel: string, n: number, ...reply: unknown[]) => { if (channel === MEDIA_CHANGED) media.told++; else replies.get(n)!(reply); } } };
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
    const document = { createElement: (tag: string) => tag === 'canvas' ? new Canvas(0, 0) : ({ muted: false, playsInline: false, srcObject: null, videoWidth: 100, videoHeight: 100,
      readyState: 4, play: async () => {}, requestVideoFrameCallback: (fn: () => void) => { media.waiting.push(fn); } }) };
    // Each encoded picture is the list of rectangles its last paint filled: the background, then the masks.
    class Canvas {
      width: number; height: number; fills: number[][] = [];
      constructor(width: number, height: number) { this.width = width; this.height = height; }
      getContext() {
        return { fillRect: (...r: number[]) => this.fills.push(r), beginPath() {}, rect() {}, clip() {}, save() {}, restore() {},
          getImageData: (_x: number, _y: number, width: number, height: number) => {
            const { differs } = media, at = typeof differs === 'function' ? differs : () => differs;
            return { width, height, data: new Uint8Array(width * height * 4).map((_, i) => at(i / 4 % width | 0, i / 4 / width | 0, width) ? 255 : 0) };
          },
          drawImage: (source: unknown) => { if (source instanceof Canvas) this.fills.push(...source.fills.splice(0)); } };
      }
      toDataURL(type: string) { return `data:${type};base64,${btoa(JSON.stringify(this.fills.splice(0)))}`; }
    }
    class Decoder {
      state = 'configured'; output: (frame: unknown) => void;
      constructor(init: { output: (frame: unknown) => void }) { this.output = init.output; }
      configure() {}
      decode() { this.output({ displayWidth: media.pushed.width, displayHeight: media.pushed.height, close() {} }); }
      flush() { return Promise.resolve(); }
      close() { this.state = 'closed'; }
    }
    Object.assign(globalThis, { window: { addEventListener() {} }, document, OffscreenCanvas: class extends Canvas {
      constructor(width: number, height: number) { super(width, height); media.surfaces++; }
    }, VideoDecoder: Decoder,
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
  const tile = { id: 'display:11', bounds: { x: 0, y: 0, width: 100, height: 100 }, points: 100 };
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
  const tile = { id: 'screen:12', bounds: { x: 0, y: 0, width: 100, height: 100 }, points: 100 };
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
  const tile = { id: 'display:1', bounds: { x: 0, y: 0, width: 100, height: 100 }, points: 100 };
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

test('a pushed picture with a change is told once until the desktop is read again, and only to one who watches', async () => {
  const ask = await mediaPage();
  const tile = { id: 'display:3', bounds: { x: 0, y: 0, width: 100, height: 100 }, points: 100 };
  const push = async () => { await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now(), excluded: [] } }); return media.told; };
  const desktop = async (watch: boolean, force = false) => (await ask({ tiles: [tile], crop: null, masks: [], shown: [], side: 100, purpose: 'desktop', generation: 3, force, watch }))[0] as Picture | null;
  await ask({ ids: [tile.id], fps: 1, sharing: 3, motion: null });
  media.told = 0;
  await push();
  await desktop(true, true);
  assert.equal(await push(), 0, 'an unchanged one');
  media.differs = true;
  assert.equal(await push(), 1);
  assert.equal(await push(), 1);
  assert.ok(await desktop(true), 'what it told of gives a new picture');
  assert.equal(await push(), 2);
  await desktop(false);
  assert.equal(await push(), 2);
  media.differs = false;
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test('a change that is gone again gives no picture, and one on another display does not make a thin one large', async () => {
  const ask = await mediaPage();
  const tiles = [{ id: 'display:5', bounds: { x: 0, y: 0, width: 800, height: 400 }, points: 800 }, { id: 'display:6', bounds: { x: 800, y: 0, width: 400, height: 400 }, points: 400 }];
  const push = async () => { for (const { id, bounds } of tiles) { media.pushed = bounds; await ask({ push: id, frame: { avc: '', ...bounds, at: Date.now(), excluded: [] } }); } };
  const desktop = async (force = false) => (await ask({ tiles, crop: null, masks: [], shown: [], side: 2000, purpose: 'desktop', generation: 5, force, watch: true }))[0] as Picture | null;
  await ask({ ids: tiles.map(t => t.id), fps: 1, sharing: 5, motion: null });
  await push();
  const first = (await desktop(true))!, large = first.views![0].width / 4;
  assert.equal(first.changed, null, 'one that was compared with none');
  assert.equal('changedRows' in first, false);
  media.told = 0;
  media.differs = true;
  await push();
  assert.equal(media.told, 1);
  media.differs = false;
  await push();
  assert.equal(await desktop(), null, 'a menu that opened and closed');
  // The pixels of a lone bar are read apart, 4 wide.
  const caret = (x: number, y: number, width: number) => width === 4 ? x < 2 : x === 50 && y >= 50 && y < 56;
  media.told = 0;
  media.differs = caret;
  await push();
  media.differs = false;
  await push();
  assert.equal(await desktop(), null);
  media.differs = caret;
  await push();
  assert.equal(media.told, 2, 'a caret that blinked off before the look is told of again: no picture shows it there yet');
  assert.equal((await desktop())!.changed, 0);
  media.differs = true;
  await push();
  media.differs = caret;
  await push();
  assert.equal(await desktop(), null, 'a menu that opened and closed while the caret is off');
  const bar = (_x: number, y: number) => y === 10;
  media.differs = (x, y) => x < large && bar(x, y);
  await push();
  const line = (await desktop())!;
  assert.equal(line.changed, 0);
  const blank = [0, 0, 0];
  assert.deepEqual(line.changedRows, [blank, [25, 0, 25], ...Array(11).fill(blank)], 'a thin line still changes the row it crosses');
  media.differs = (x, y) => x < large ? bar(x, y) : y > 40 && y < 60;
  await push();
  const both = (await desktop())!;
  assert.equal(both.changed, 0);
  assert.deepEqual(both.changedRows, line.changedRows, 'a side display adds no changed squares');
  media.differs = (x, y) => x >= 128 && x < 176 && y >= 8 && y < 24;
  await push();
  const hover = (await desktop())!;
  assert.equal(hover.changed, 12);
  assert.deepEqual(hover.changedRows, [blank, [6, 16, 22], [6, 16, 22], ...Array(10).fill(blank)],
    'a hover at the right does not cover buttons on the left in the same rows');
  media.differs = (x, y) => (x < 8 || x === 24) && (y < 10 || y >= 96);
  await push();
  const moved = (await desktop())!;
  assert.equal(moved.changed, 6);
  assert.deepEqual(moved.changedRows, [[2, 0, 4], [2, 0, 4], ...Array(10).fill(blank), [2, 0, 4]],
    'each square counts once, even in the last partial row, and gaps do not count');
  await push();
  assert.equal('changedRows' in (await desktop(true))!, false, 'a forced read forgets the pending comparison');
  media.differs = false;
  media.pushed = { width: 100, height: 100 };
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test('a follow that ends leaves none of its pictures behind while the desktop is still shared', async () => {
  const ask = await mediaPage();
  Object.assign(globalThis, { MediaStreamTrackProcessor: class {
    readable = new ReadableStream({ start: c => { c.enqueue({ timestamp: 0, displayWidth: 64, displayHeight: 48, close() {} }); } });
  } });
  const follow = (motion: string | null) => ask({ ids: ['display:7'], fps: 1, sharing: 7, motion });
  const picture = async () => {
    const start = performance.now(), [reply, error] = await ask({ motion: [0, 0, 1, 1], side: 64, masks: [], bounds: null, whole: true });
    assert.equal(error, undefined);
    assert.ok(reply);
    return performance.now() - start;
  };
  await follow('window:1:0');
  await picture();
  const made = media.surfaces;
  await follow(null);
  await follow('window:1:0');
  assert.ok(await picture() < 200, 'the first picture is not held back as a repeat of the last follow');
  assert.equal(media.surfaces - made, 2, 'nor drawn over what that one left');
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test('a track tells of a change as well, and nobody waits for its frames while the shell does not watch', async () => {
  const ask = await mediaPage();
  const tile = { id: 'screen:4', bounds: { x: 0, y: 0, width: 100, height: 100 }, points: 100 };
  const desktop = (watch: boolean, force = false) => ask({ tiles: [tile], crop: null, masks: [], shown: [], side: 100, purpose: 'desktop', generation: 4, force, watch });
  const frame = () => { for (const fn of media.waiting.splice(0)) fn(); return media.told; };
  media.waiting = [];
  media.told = 0;
  await ask({ ids: [tile.id], fps: 10, sharing: 4, motion: null });
  await desktop(true, true);
  assert.equal(frame(), 0, 'an unchanged one');
  media.differs = true;
  assert.equal(frame(), 1);
  await desktop(true);
  assert.equal(media.waiting.length, 1, 'once for each frame');
  await desktop(false);
  frame();
  assert.equal(media.waiting.length, 0);
  await desktop(true);
  assert.equal(frame(), 2, 'watched again');
  media.differs = false;
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test("a control read between two desktop pictures leaves the desktop's own masks on the next pushed picture", async () => {
  const ask = await mediaPage();
  const tile = { id: 'display:2', bounds: { x: 0, y: 0, width: 100, height: 100 }, points: 100 };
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
  const tile = { id: 'display:4', bounds: { x: 0, y: 0, width: 100, height: 100 }, points: 100 };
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

/** Displays as [their pixels, their bounds as captured, the longer side in points]: macOS captures in points, Windows in pixels. */
const MACBOOK = [[3024, 1964], [0, 0, 1512, 982], 1512] as const;
const QHD = [[2560, 1440], [0, 0, 2560, 1440], 2560] as const;
const UHD_200 = [[3840, 2160], [0, 0, 3840, 2160], 1920] as const;
const UHD_100 = [[3840, 2160], [0, 0, 3840, 2160], 3840] as const;
const BESIDE = [[1920, 1080], [-1920, 200, 1920, 1080], 1920] as const;
const CLAUDE = { side: 2576, patches: 4784 }, OLDER_CLAUDE = { side: 1568, patches: 1568 }, OPENAI = { side: 2560 };

test('the large view has the pixels its text needs, the picture is no larger than the model takes, and its masks lie where they belong', async () => {
  const ask = await mediaPage();
  let generation = 20;
  for (const [displays, limit, size, large] of [
    [[MACBOOK], CLAUDE, [1588, 1031], [1588, 1031]],
    [[MACBOOK], OPENAI, [1588, 1031], [1588, 1031]],
    [[MACBOOK], OLDER_CLAUDE, [1372, 891], [1372, 891]],
    [[QHD], CLAUDE, [2560, 1440], [2560, 1440]],
    [[QHD], OPENAI, [2560, 1440], [2560, 1440]],
    [[QHD], OLDER_CLAUDE, [1456, 819], [1456, 819]],
    [[UHD_200], CLAUDE, [2016, 1134], [2016, 1134]],
    [[UHD_200], OPENAI, [2016, 1134], [2016, 1134]],
    [[UHD_100], CLAUDE, [2576, 1449], [2576, 1449]],
    [[UHD_100], OPENAI, [2560, 1440], [2560, 1440]],
    [[MACBOOK, BESIDE], CLAUDE, [1908, 1031], [1588, 1031]],
    [[MACBOOK, BESIDE], OPENAI, [1908, 1031], [1588, 1031]],
    [[QHD, BESIDE], CLAUDE, [2576, 1269], [2256, 1269]],
    [[QHD, BESIDE], OPENAI, [2560, 1260], [2240, 1260]],
  ] as const) {
    generation++;
    const tiles = displays.map(([, [x, y, width, height], points], i) => ({ id: `display:${generation}${i}`, bounds: { x, y, width, height }, points }));
    await ask({ ids: tiles.map(t => t.id), fps: 1, sharing: generation, motion: null });
    for (const [i, [[width, height]]] of displays.entries()) {
      media.pushed = { width, height };
      await ask({ push: tiles[i].id, frame: { avc: '', width, height, at: Date.now(), excluded: [] } });
    }
    const last = tiles.at(-1)!.bounds, mask = { x: last.x + 700, y: last.y + 500, width: 90, height: 30 };
    const [reply, error] = await ask({ tiles, crop: null, masks: [mask], shown: [], ...limit, purpose: 'desktop', generation, force: true });
    assert.equal(error, undefined);
    const picture = reply as Picture, view = picture.views!.at(-1)!, name = JSON.stringify([displays, limit]);
    assert.deepEqual([picture.width, picture.height], size, name);
    assert.deepEqual([picture.views![0].width, picture.views![0].height], large, name);
    // Each display's own fills follow its drawing: the last one's come last.
    const [x, y, width, height] = fills(picture).at(-1)!, zoom = view.width / last.width;
    const left = view.x + 700 * zoom, top = view.y + 500 * view.height / last.height;
    assert.ok(x <= left && y <= top && x + width >= left + 90 * zoom && y + height >= top + 30 * zoom && width <= 90 * zoom + 6 && height <= 30 * zoom + 6, name);
  }
  media.pushed = { width: 100, height: 100 };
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

test('a pushed picture captured before a new allowed area is marked stale until a newer frame arrives', async () => {
  const ask = await mediaPage();
  const tile = { id: 'display:19', bounds: { x: 0, y: 0, width: 100, height: 100 }, points: 100 };
  const push = (at: number) => ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at, excluded: [] } });
  const desktop = async (allowed: typeof tile.bounds[], masks: Mask[] = []) =>
    (await ask({ tiles: [tile], crop: null, masks, allowed, shown: [], side: 100, purpose: 'desktop', generation: 19, force: true }))[0] as Picture;
  await ask({ ids: [tile.id], fps: 1, sharing: 19, motion: null });
  const firstWindow = { x: 0, y: 0, width: 40, height: 40 }, secondWindow = { x: 60, y: 60, width: 40, height: 40 };
  await push(Date.now());
  assert.equal((await desktop([firstWindow])).stale, undefined);
  await pause(5);
  assert.equal((await desktop([firstWindow], [{ x: 10, y: 10, width: 10, height: 10 }])).stale, undefined, 'a mask change under the same allowed area is not stale');
  await pause(5);
  assert.equal((await desktop([secondWindow])).stale, true, 'the pushed frame predates the new allowed cover');
  await push(Date.now());
  assert.equal((await desktop([secondWindow])).stale, undefined, 'a frame captured after the new allowed cover is fresh');
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});
