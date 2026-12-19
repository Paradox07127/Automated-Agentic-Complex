// This isolated document has no product bridge. Only a requested crop or a masked, downsampled
// desktop leaves it. Streams stay resident and consumers draw the current video surface on demand.
import { ipcRenderer } from 'electron';
import { VideoTrack } from './video.ts';
import { coverFor, desktopLayout, extent, MEDIA_REPLY, MEDIA_REQUEST, noteCover, project, PUSHED_FEED, pushTo, withinView, type Cover, type MediaMessage, type Picture, type RenderRequest, type VideoPicture } from '../common/capture.ts';

/** A display's current picture: a Chromium track, or the last key frame the shell pushed (`PUSHED_FEED`). */
interface Feed {
  fps: number;
  open(): boolean;
  /** Null while there is no picture to draw. A pushed picture carries its capture time. */
  picture(): { source: CanvasImageSource; width: number; height: number; at?: number } | null;
  close(): void;
  push?(frame: VideoPicture | null): Promise<void>;
  /** A pushed feed: when its picture was captured, or when it opened before the first. */
  captured?(): number;
}
const video = new VideoTrack();
let sharing: number | null = null;
const feeds = new Map<string, Feed>();
let layout: { key: string; value: ReturnType<typeof desktopLayout> } | undefined;
let generation = -1;
let last: Uint8ClampedArray | undefined;

async function sources(ids: string[], fps: number, owner: number | null): Promise<void> {
  if (sharing !== owner) {
    // A motion consumer may outlive sharing. Its surface and feed cannot retain desktop content.
    video.close();
    sharing = owner;
    layout = undefined;
    last = undefined;
    for (const key of buffers.keys()) if (key !== 'motion') buffers.delete(key);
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
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
      mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: id, maxFrameRate: fps,
        maxWidth: 8192, maxHeight: 8192 },
    } } as unknown as MediaStreamConstraints);
    try {
      video.srcObject = stream;
      await video.play();
      if (!video.videoWidth || !stream.active) throw new Error('no_frames');
      feeds.set(id, { fps, open: () => stream.active,
        picture: () => !stream.active || stream.getVideoTracks()[0]?.muted || video.readyState < 2 ? null
          : { source: video, width: video.videoWidth, height: video.videoHeight },
        close: () => {
          stream.getTracks().forEach(t => t.stop());
          video.srcObject = null;
        } });
    } catch (error) {
      stream.getTracks().forEach(t => t.stop());
      throw error;
    }
  }
}

function pushed(fps: number): Feed {
  const track = new VideoTrack();
  let surface: OffscreenCanvas | null = null, at = Date.now(), ended = false;
  const close = () => {
    ended = true;
    surface = null;
    track.close();
  };
  return { fps, open: () => !ended, close, captured: () => at,
    picture: () => surface && { source: surface, width: surface.width, height: surface.height, at },
    async push(frame) {
      if (!frame) return close();
      const next = surface?.width === frame.width && surface.height === frame.height ? surface : new OffscreenCanvas(frame.width, frame.height);
      await track.image(frame, next);
      if (ended) throw new Error('stream_ended');
      surface = next;
      at = frame.at;
    } };
}

function difference(pixels: Uint8ClampedArray): number {
  if (!last || pixels.length !== last.length) return 1;
  let changed = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (Math.abs(pixels[i] - last[i]) + Math.abs(pixels[i + 1] - last[i + 1]) + Math.abs(pixels[i + 2] - last[i + 2]) > 18) changed++;
  }
  return changed / (pixels.length / 4);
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

async function draw(request: RenderRequest | VideoPicture): Promise<Picture | null> {
  if ('avc' in request) {
    const { width, height, change, at } = request;
    const surface = canvas('video', width, height);
    await video.image(request, surface);
    return { width, height, change, at, data: await encodeImage(surface, 'desktop') };
  }
  const { tiles, crop, purpose, side, masks, allowed } = request;
  const pictures = tiles.map(tile => {
    const picture = feeds.get(tile.id)?.picture();
    if (!picture) throw new Error('no_frames');
    return picture;
  });
  const now = Date.now(), oldest = Math.min(now, ...[...feeds.values()].map(f => f.captured?.() ?? now));
  const history = noteCover(covers.get(purpose) ?? [], masks, allowed, now, oldest);
  covers.set(purpose, history);
  // A pushed picture taken before the masks moved may show what they now hide: it keeps the old masks too.
  const { at, masks: hidden, allowed: shown } = coverFor(history, pictures.map(p => p.at), now);
  const bounds = tiles.map(({ bounds: b }, i) => purpose === 'motion' && hidden.length === 0 && shown.length === 0
    ? { x: 0, y: 0, width: pictures[i].width, height: pictures[i].height } : b);
  const area = crop ?? extent(bounds);
  const density = Math.max(...bounds.map((b, i) => Math.min(pictures[i].width / b.width, pictures[i].height / b.height)));
  const scale = Math.min(density, side / Math.max(area.width, area.height));
  // Chromium can adapt a track's resolution while the user speaks. Keep the same coordinate space
  // until the display order, agreed bounds or session changes. drawImage scales the incoming texture.
  let desktop: ReturnType<typeof desktopLayout> | undefined;
  if (purpose === 'desktop') {
    const key = JSON.stringify([request.generation, side, tiles]);
    if (!layout || layout.key !== key) {
      layout = { key, value: desktopLayout(pictures.map(v => ({ width: v.width, height: v.height })), side) };
    }
    desktop = layout.value;
  }
  // AVC 4:2:0 has even dimensions. Pad with the same dark background, never stretch desktop coordinates.
  const pad = (n: number) => request.video ? n + (n % 2) : n;
  const width = desktop ? pad(desktop.width) : Math.max(1, Math.round(area.width * scale));
  const height = desktop ? pad(desktop.height) : Math.max(1, Math.round(area.height * scale));
  const paint = (surface: OffscreenCanvas) => {
    const ctx = surface.getContext('2d', { alpha: false, willReadFrequently: surface.width <= 160 })!;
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
        const b = withinView(r, source, view);
        ctx.fillRect(Math.floor(b.x) - 2, Math.floor(b.y) - 2, Math.ceil(b.width) + 5, Math.ceil(b.height) + 5);
      }
      ctx.restore();
    }
    return ctx;
  };
  let change = 1;
  if (purpose === 'desktop') {
    const grid = canvas('grid', 128, Math.max(1, Math.round(height / width * 128)));
    const pixels = paint(grid).getImageData(0, 0, grid.width, grid.height).data;
    if (generation === request.generation && !request.force) change = difference(pixels);
    if (change === 0) return null;
    last = pixels;
    generation = request.generation;
  }
  const surface = canvas(purpose, width, height);
  paint(surface);
  let sample = surface;
  if (desktop && request.video) {
    sample = canvas('video', width, height);
    await video.image(surface, sample, feeds.get(tiles[0].id)!.fps);
  }
  return { width, height, at, data: await encodeImage(sample, purpose), change, views: desktop?.views };
}

async function encodeImage(surface: OffscreenCanvas, purpose: RenderRequest['purpose']) {
  const blob = await surface.convertToBlob({ type: purpose === 'control' ? 'image/png' : 'image/jpeg',
    quality: purpose === 'motion' ? .72 : .84 });
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(blob);
  });
}

export function installCapture() {
  window.addEventListener('pagehide', () => video.close(), { once: true });
  ipcRenderer.on(MEDIA_REQUEST, async (_event, n: number, request: MediaMessage) => {
    try {
      const result = 'ids' in request ? await sources(request.ids, request.fps, request.sharing)
        : 'push' in request ? await pushTo(feeds.get(request.push), request.frame) : await draw(request);
      ipcRenderer.send(MEDIA_REPLY, n, result);
    } catch (error) {
      ipcRenderer.send(MEDIA_REPLY, n, null, error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'permission_denied' : 'capture_failed');
    }
  });
}
