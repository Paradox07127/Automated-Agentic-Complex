// This isolated document has no product bridge. Only a requested crop, a masked, downsampled desktop, and motion
// pictures of the followed window or display, with a preview of all of it, leave it. Streams stay resident
// and consumers draw the current video surface on demand.
import { ipcRenderer } from 'electron';
import type { Rect } from '../common/attention.ts';
import { VideoTrack } from './video.ts';
import { coverFor, desktopLayout, extent, MEDIA_CHANGED, MEDIA_REPLY, MEDIA_REQUEST, noteCover, project, PUSHED_FEED, pushTo, withinView, type ChangedRow, type Cover, type MediaMessage, type MotionPicture, type MotionRequest, type Picture, type RenderRequest, type VideoPicture } from '../common/capture.ts';

/** A display's current picture: a Chromium track, or the last key frame the shell pushed (`PUSHED_FEED`). */
interface Feed {
  fps: number;
  open(): boolean;
  /** Null while there is no picture to draw. `at`: when it was captured, or read from a track. */
  picture(): { source: CanvasImageSource; width: number; height: number; at: number; excluded?: number[] } | null;
  close(): void;
  push?(frame: VideoPicture | null): Promise<void>;
  /** Has the next frame of a track compared. */
  watch?(): void;
  /** When its picture was captured at the earliest, which its masks go by; a pushed feed's, when it opened before the first. */
  captured(): number;
}
let sharing: number | null = null;
const feeds = new Map<string, Feed>();
let layout: { key: string; value: ReturnType<typeof desktopLayout> } | undefined;
let generation = -1;

/** A Chromium track of a window or display. */
function open(id: string, fps: number): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({ audio: false, video: {
    mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: id, maxFrameRate: fps,
      maxWidth: 8192, maxHeight: 8192 },
  } } as unknown as MediaStreamConstraints);
}

/** The number of the latest `sources` request; a track opened for an earlier one, which the shell gave up waiting for, is stopped. */
let asked = 0;
/** How much older than now a display track's picture is read as: three frames, and at least this. */
const TRACK_LAG_MS = 100;
async function sources(ids: string[], fps: number, owner: number | null, motion: string | null): Promise<void> {
  const mine = ++asked;
  if (sharing !== owner) {
    // A motion consumer may outlive sharing. Its surface cannot retain desktop content.
    sharing = owner;
    layout = undefined;
    watched = null;
    buffers.clear();
  }
  for (const [id, feed] of feeds) {
    if (!ids.includes(id) || feed.fps !== fps || !feed.open()) {
      feed.close();
      feeds.delete(id);
    }
  }
  for (const id of ids) {
    if (feeds.has(id)) continue;
    if (id.startsWith(PUSHED_FEED)) {
      feeds.set(id, pushed(fps));
      continue;
    }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    const stream = await open(id, fps);
    try {
      video.srcObject = stream;
      await video.play();
      if (!video.videoWidth || !stream.active) throw new Error('no_frames');
      if (mine !== asked) throw new Error('stream_ended');
      // The <video> shows a frame some time after it was captured, and does not say when: read it as that much older.
      const captured = () => Date.now() - Math.max(TRACK_LAG_MS, 3000 / fps);
      // Chromium gives no frame while the screen stays as it is, and one that is waited for costs a pass of the page.
      let waiting = false;
      const watch = () => {
        if (waiting) return;
        waiting = true;
        video.requestVideoFrameCallback(() => {
          waiting = false;
          if (!watched || !stream.active) return;
          notice();
          watch();
        });
      };
      feeds.set(id, { fps, watch, open: () => stream.active, captured,
        picture: () => !stream.active || stream.getVideoTracks()[0]?.muted || video.readyState < 2 ? null
          : { source: video, width: video.videoWidth, height: video.videoHeight, at: Date.now() },
        close: () => {
          stream.getTracks().forEach(t => t.stop());
          video.srcObject = null;
        } });
    } catch (error) {
      stream.getTracks().forEach(t => t.stop());
      throw error;
    }
  }
  if (followed && (followed.id !== motion || !followed.open())) {
    followed.close();
    followed = sent = null;
    for (const name of ['motion', 'preview']) buffers.delete(name);
  }
  if (motion !== null && !followed) {
    const stream = await open(motion, 60);
    try {
      if (mine !== asked) throw new Error('stream_ended');
      followed = follow(motion, stream);
    } catch (error) {
      stream.getTracks().forEach(t => t.stop());
      throw error;
    }
  }
}

// Chromium's, on tracks of a window; not in TypeScript's DOM.
declare const MediaStreamTrackProcessor: new (init: { track: MediaStreamTrack; maxBufferSize: number }) => { readable: ReadableStream<VideoFrame> };

/** How long to wait for a window to change before its picture is sent again. */
const STILL_MS = 250;
/** The followed window or display; its frames are read as they are captured, before a <video> would show them. */
let followed: ReturnType<typeof follow> | null = null;
function follow(id: string, stream: MediaStream) {
  const [track] = stream.getVideoTracks();
  const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader();
  let last: VideoFrame | null = null, fresh = false, arrived = Promise.withResolvers<void>();
  const wake = () => {
    arrived.resolve();
    arrived = Promise.withResolvers();
  };
  // Read all the time: a frame left waiting in the stream would be older than the newest one.
  void (async () => {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      last?.close();
      last = read.value;
      fresh = true;
      wake();
    }
  })().catch(() => {
    last?.close();
    last = null;
  }).then(() => arrived.resolve());
  return { id, open: () => stream.active,
    /** The frame after the one given last, which a still window gives again after STILL_MS. */
    async frame(): Promise<VideoFrame> {
      if (!fresh) {
        const still = last ? setTimeout(wake, STILL_MS) : undefined;
        await arrived.promise;
        clearTimeout(still);
      }
      fresh = false;
      if (!last || !stream.active || track.muted) throw new Error('no_frames');
      return last;
    },
    close: () => {
      track.stop();
      void reader.cancel();
      last?.close();
      last = null;
    } };
}

function pushed(fps: number): Feed {
  const track = new VideoTrack();
  let surface: OffscreenCanvas | null = null, at = Date.now(), excluded: number[] = [], ended = false;
  const close = () => {
    ended = true;
    surface = null;
    track.close();
  };
  return { fps, open: () => !ended, close, captured: () => at,
    picture: () => surface && { source: surface, width: surface.width, height: surface.height, at, excluded },
    async push(frame) {
      if (!frame) return close();
      const next = surface?.width === frame.width && surface.height === frame.height ? surface : new OffscreenCanvas(frame.width, frame.height);
      await track.image(frame, next);
      if (ended) throw new Error('stream_ended');
      surface = next;
      at = frame.at;
      excluded = frame.excluded;
      notice();
    } };
}

const buffers = new Map<string, OffscreenCanvas>();
/** Per purpose, the masks and allowed areas it drew under since the oldest pushed picture was captured. */
const covers = new Map<string, Cover[]>();
function canvas(key: string, w: number, h: number) {
  const existing = buffers.get(key);
  if (existing && existing.width === w && existing.height === h) return existing;
  const surface = new OffscreenCanvas(w, h);
  buffers.set(key, surface);
  return surface;
}

/** Bounds of the pixels left of `until` whose red, green and blue sum to more than `level`. With `rows`, count the
 *  8 by 8 squares with such a pixel in each row of squares. */
function marked({ data, width }: ImageData, level: number, until = width, rows?: ChangedRow[]) {
  let left = width, right = -1, top = -1, bottom = -1;
  // Reading top to bottom, each column need only remember the last row counted in it (one-based).
  const counted = rows && new Uint32Array(Math.ceil(until / 8));
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] + data[i + 1] + data[i + 2] <= level) continue;
    const x = i / 4 % width;
    if (x >= until) continue;
    bottom = Math.floor(i / 4 / width);
    if (top < 0) top = bottom;
    left = Math.min(left, x);
    right = Math.max(right, x);
    if (rows && counted && counted[x >> 3] !== (bottom >> 3) + 1) {
      const column = x >> 3, row = rows[bottom >> 3];
      counted[column] = (bottom >> 3) + 1;
      if (!row[0] || column < row[1]) row[1] = column;
      row[2] = Math.max(row[2], column + 1);
      row[0]++;
    }
  }
  return top < 0 ? null : { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/** Left, top and height of the last lone thin bar that gave a new picture: a text caret may blink there. */
let caret: number[] = [];
/** When that bar was last seen to come or go, and whether it now differs from the picture sent. */
let turned = 0, away = false;
/** Longer than half a blink of a text caret and the wait between two looks (`IDLE_MS` in frames.ts) together. */
const BLINK_MS = 1500;
type Change = { changed: number; changedRows: ChangedRow[]; blink?: boolean };
/** The last desktop request that asked to watch the screen, the change announced to the shell, and whether a newer frame came. */
let watched: RenderRequest | null = null, told: Change | null = null, newer = false;
/** Compare `newest` with `sent` at model resolution. Returns null for no change and sets blink when just the caret blinked.
 *  The graphics card leaves the difference on `newest`. Only a sixteenth of the pixels is read back. */
function difference(newest: OffscreenCanvasRenderingContext2D, sent: OffscreenCanvas, large: Rect): Change | null {
  const { width, height } = sent, half = canvas('difference', Math.ceil(width / 2), Math.ceil(height / 2));
  newest.globalCompositeOperation = 'difference';
  newest.drawImage(sent, 0, 0);
  newest.globalCompositeOperation = 'source-over';
  // Halved exactly twice, each pixel is the mean of 4 by 4: a larger step at once skips pixels, and with them a letter.
  const means = half.getContext('2d', { alpha: false })!;
  means.globalCompositeOperation = 'copy';
  means.drawImage(newest.canvas, 0, 0, width / 2, height / 2);
  means.drawImage(half, 0, 0, width / 2, height / 2, 0, 0, width / 4, height / 4);
  const pixels = means.getImageData(0, 0, Math.ceil(width / 4), Math.ceil(height / 4)), change = marked(pixels, 18);
  if (!change) {
    if (away) turned = performance.now();
    away = false;
    return null;
  }
  const changedRows = Array.from({ length: Math.ceil(large.height / 32) }, (): ChangedRow => [0, 0, 0]);
  const main = marked(pixels, 18, large.width / 4, changedRows);
  const changed = main && Math.min(main.width, main.height) >= 8 ? changedRows.reduce((n, row) => n + row[0], 0) : 0;
  if (change.width > 2) return { changed, changedRows };
  const bar = marked(newest.getImageData(change.left * 4, change.top * 4, change.width * 4, change.height * 4), 60);
  if (!bar || bar.width > 3 || bar.height < 12) return { changed, changedRows };
  // An l or a caret on another line looks the same: only a bar at the last one's place that goes away again in time is a blink.
  const place = [change.left * 4 + bar.left, change.top * 4 + bar.top, bar.height];
  const now = performance.now(), blinks = now - turned < BLINK_MS && place.every((v, i) => Math.abs(v - caret[i]) < 2);
  if (!blinks || !away) turned = now;
  away = blinks;
  if (blinks) return { changed, changedRows, blink: true };
  caret = place;
  return { changed, changedRows };
}

/** Tells the shell once when the screen no longer is as the last desktop picture. */
function notice() {
  newer = true;
  if (!watched || told !== null || !watched.tiles.every(t => feeds.get(t.id)?.picture())) return;
  const { width, height, views, paint } = compose(watched);
  const change = difference(paint(canvas('newest', width, height)), canvas('desktop', width, height), views![0]);
  told = change?.blink ? null : change;
  newer = false;
  if (told !== null) ipcRenderer.send(MEDIA_CHANGED);
}

/** The size of the picture `request` asks for, when it was taken, its views, and what paints it. */
function compose(request: RenderRequest) {
  const { tiles, crop, purpose, side, patches, masks, allowed } = request;
  const pictures = tiles.map(tile => {
    const picture = feeds.get(tile.id)?.picture();
    if (!picture) throw new Error('no_frames');
    return picture;
  });
  const now = Date.now(), oldest = Math.min(now, ...[...feeds.values()].map(f => f.captured()));
  const history = noteCover(covers.get(purpose) ?? [], masks, allowed, now, oldest);
  covers.set(purpose, history);
  // A picture taken before the masks moved may show what they now hide: it keeps the old masks too. A control read
  // has no masks of its own: it keeps every one of the desktop's in force since the picture, and never adds to the desktop's history.
  // agentd takes a picture as after an action by its `at`: a track's goes out as when it was read.
  const times = tiles.map(t => feeds.get(t.id)!.captured()), own = coverFor(history, times, now);
  const under = purpose === 'control' ? coverFor(covers.get('desktop') ?? [], times, now) : { masks: [], allowed: [] };
  const at = Math.min(now, ...pictures.map(p => p.at)), hidden = [...own.masks, ...under.masks], shown = [...own.allowed, ...under.allowed];
  const stale = purpose === 'desktop' && tiles[0].id.startsWith(PUSHED_FEED) && shown.some(set => JSON.stringify(set) !== JSON.stringify(allowed));
  const bounds = tiles.map(t => t.bounds);
  const area = crop ?? extent(bounds);
  const density = Math.max(...bounds.map((b, i) => Math.min(pictures[i].width / b.width, pictures[i].height / b.height)));
  const scale = Math.min(density, side / Math.max(area.width, area.height));
  // Chromium can adapt a track's resolution while the user speaks. Keep the same coordinate space
  // until the display order, agreed bounds or session changes. drawImage scales the incoming texture.
  let desktop: ReturnType<typeof desktopLayout> | undefined;
  if (purpose === 'desktop') {
    const key = JSON.stringify([request.generation, side, patches, tiles]);
    if (!layout || layout.key !== key) {
      layout = { key, value: desktopLayout(pictures.map(v => ({ width: v.width, height: v.height })), tiles[0].points, side, patches) };
    }
    desktop = layout.value;
  }
  const width = desktop ? desktop.width : Math.max(1, Math.round(area.width * scale));
  const height = desktop ? desktop.height : Math.max(1, Math.round(area.height * scale));
  const paint = (surface: OffscreenCanvas) => {
    const ctx = surface.getContext('2d', { alpha: false })!;
    ctx.fillStyle = '#101214';
    ctx.fillRect(0, 0, surface.width, surface.height);
    for (const [i, source] of bounds.entries()) {
      const view = desktop ? project(desktop.views[i], { x: 0, y: 0, width, height }, surface.width, surface.height)
        : project(source, area, surface.width, surface.height);
      ctx.save();
      ctx.beginPath();
      ctx.rect(view.x, view.y, view.width, view.height);
      ctx.clip();
      for (const set of shown) {
        ctx.beginPath();
        for (const r of set) {
          const b = withinView(r, source, view);
          ctx.rect(Math.ceil(b.x), Math.ceil(b.y), Math.max(0, Math.floor(b.width) - 2), Math.max(0, Math.floor(b.height) - 2));
        }
        ctx.clip();
      }
      ctx.drawImage(pictures[i].source, view.x, view.y, view.width, view.height);
      for (const r of hidden) {
        if (r.windowId !== undefined && !request.shown.includes(r.windowId) && pictures[i].excluded?.includes(r.windowId)) continue;
        const b = withinView(r, source, view);
        ctx.fillRect(Math.floor(b.x) - 2, Math.floor(b.y) - 2, Math.ceil(b.width) + 5, Math.ceil(b.height) + 5);
      }
      ctx.restore();
    }
    return ctx;
  };
  return { width, height, at, views: desktop?.views, paint, stale };
}

function draw(request: RenderRequest): Picture | null {
  const { purpose } = request, { width, height, at, views, paint, stale } = compose(request);
  const surface = canvas(purpose, width, height);
  let changed: number | null | undefined, changedRows: ChangedRow[] | undefined;
  if (purpose === 'desktop') {
    const compared = generation === request.generation && !request.force;
    const found = !compared ? undefined : told !== null && !newer ? told : difference(paint(canvas('newest', width, height)), surface, views![0]);
    // A caret at a new place, which the shell was told of with 0, is a blink to a second look. Any other change told of is gone by then.
    const skip = found === null || found?.blink && told?.changed !== 0;
    watched = request.watch ? request : null;
    if (watched) for (const { id } of request.tiles) feeds.get(id)!.watch?.();
    // The bar it was told of was never sent: seen there again, it is no blink.
    if (found === null && told !== null) caret = [];
    told = null;
    if (skip) return null;
    changed = found?.changed ?? null;
    changedRows = found?.changedRows;
    generation = request.generation;
    away = false;
  }
  paint(surface);
  return { width, height, at, data: encode(surface, purpose === 'control' ? 'image/png' : 'image/jpeg', .84), views, changed,
    ...(changedRows && { changedRows }), ...(stale && { stale }) };
}

let sent: MotionPicture | null = null;
/** The track also gives frames in which the window has not changed. They are passed over, up to a quarter second. */
async function nextMotion(request: MotionRequest): Promise<MotionPicture> {
  const start = performance.now();
  let picture;
  do picture = await drawMotion(request);
  while (sent && equal(picture.jpeg, sent.jpeg) && performance.now() - start < STILL_MS);
  const { preview, ...motion } = picture;
  return sent = { ...motion, ...(preview && { whole: preview() }) };
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function drawMotion({ motion, masks, bounds, side, whole: shown }: MotionRequest) {
  if (!followed) throw new Error('no_frames');
  const frame = await followed.frame(), at = Date.now(), time = frame.timestamp / 1000;
  const whole = { x: 0, y: 0, width: frame.displayWidth, height: frame.displayHeight };
  const paint = (name: string, [left, top, right, bottom]: MotionRequest['motion']) => {
    const part = { x: left * whole.width, y: top * whole.height, width: (right - left) * whole.width, height: (bottom - top) * whole.height };
    const scale = Math.min(1, side / Math.max(part.width, part.height));
    const surface = canvas(name, Math.max(1, Math.round(part.width * scale)), Math.max(1, Math.round(part.height * scale)));
    const context = surface.getContext('2d', { alpha: false })!;
    const view = project(whole, part, surface.width, surface.height);
    context.drawImage(frame, view.x, view.y, view.width, view.height);
    context.fillStyle = '#101214';
    for (const r of bounds ? masks : []) {
      const b = withinView(r, bounds!, view);
      context.fillRect(b.x - 2, b.y - 2, b.width + 4, b.height + 4);
    }
    return () => Uint8Array.fromBase64(encode(surface, 'image/jpeg', .95));
  };
  // Both are painted before anything is awaited: the next frame to arrive closes this one.
  const picture = paint('motion', motion), preview = shown ? paint('preview', [0, 0, 1, 1]) : null;
  return { jpeg: picture(), at, time, preview };
}

const encoders = new WeakMap<OffscreenCanvas, HTMLCanvasElement>();
/** `surface` as base64. `convertToBlob` and `toBlob` wait up to a second for the page to be idle, and a hidden page may never be. */
function encode(surface: OffscreenCanvas, type: 'image/jpeg' | 'image/png', quality: number): string {
  let element = encoders.get(surface);
  if (!element) encoders.set(surface, element = Object.assign(document.createElement('canvas'), { width: surface.width, height: surface.height }));
  element.getContext('2d', { alpha: false })!.drawImage(surface, 0, 0);
  return element.toDataURL(type, quality).slice(`data:${type};base64,`.length);
}

export function installCapture() {
  ipcRenderer.on(MEDIA_REQUEST, async (_event, n: number, request: MediaMessage) => {
    try {
      const result = 'ids' in request ? await sources(request.ids, request.fps, request.sharing, request.motion)
        : 'motion' in request ? await nextMotion(request)
        : 'push' in request ? await pushTo(feeds.get(request.push), request.frame) : draw(request);
      ipcRenderer.send(MEDIA_REPLY, n, result);
    } catch (error) {
      ipcRenderer.send(MEDIA_REPLY, n, null, error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'permission_denied' : 'capture_failed');
    }
  });
}
