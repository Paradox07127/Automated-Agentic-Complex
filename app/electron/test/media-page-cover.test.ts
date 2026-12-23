// The media page (src/preload/capture.ts) over a fake ipcRenderer, Chromium's media and canvases: which masks a picture is
// painted under when what they hide moved after it was captured. Nothing here captures the real screen.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type { MediaMessage, Picture } from '../src/common/capture.ts';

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
    const getUserMedia = async () => {
      const track = { stopped: false, muted: false, stop() { this.stopped = true; } };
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
    const [picture, error] = await ask({ tiles: [tile], crop: tile.bounds, masks: [], side: 2560, purpose: 'control', generation: 11 });
    assert.equal(error, undefined);
    return fills(picture);
  };
  await ask({ ids: [tile.id], fps: 1, sharing: 11, motion: null });
  // The refused window lies over the target when the picture is taken and when the desktop draws it.
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now() - 1000, change: 1 } });
  await ask({ tiles: [tile], crop: null, masks: [{ x: 10, y: 10, width: 20, height: 20 }], side: 100, purpose: 'desktop', generation: 11, force: true });
  // It moves away; the control read comes before the desktop's next picture.
  assert.deepEqual(await control(), [[8, 8, 25, 25]], 'the picture still shows it where it was');
  await pause(5);
  await ask({ tiles: [tile], crop: null, masks: [], side: 100, purpose: 'desktop', generation: 11, force: true });
  await pause(5);
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now(), change: 1 } });
  assert.deepEqual(await control(), [], 'a picture taken after it left is cropped unmasked');
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test('a display track lags its capture: a picture drawn just after a refused window moved keeps its old place masked too, and only then', async () => {
  const ask = await mediaPage();
  const tile = { id: 'screen:12', bounds: { x: 0, y: 0, width: 100, height: 100 } };
  const desktop = async (masks: typeof tile.bounds[]) => {
    const [picture, error] = await ask({ tiles: [tile], crop: null, masks, side: 100, purpose: 'desktop', generation: 12, force: true });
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

test('a changed display track picture read after an action is sent as taken when it was read, so agentd counts it as after the action', async () => {
  const ask = await mediaPage();
  const tile = { id: 'screen:13', bounds: { x: 0, y: 0, width: 100, height: 100 } };
  await ask({ ids: [tile.id], fps: 60, sharing: 13, motion: null });
  const acted = Date.now();
  const [picture, error] = await ask({ tiles: [tile], crop: null, masks: [], side: 100, purpose: 'desktop', generation: 13 });
  assert.equal(error, undefined);
  const { at, change } = picture as Picture;
  assert.ok(change > 0);
  assert.ok(at >= acted - 5, `sent as ${acted - at} ms before the action`);
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});
