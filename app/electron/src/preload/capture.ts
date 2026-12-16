// This isolated document has no product bridge. Only a requested crop or a masked, downsampled
// desktop leaves it. Streams stay resident and consumers draw the current video surface on demand.
import { ipcRenderer } from 'electron';
import { desktopLayout, extent, MEDIA_REPLY, MEDIA_REQUEST, project, withinView, type Picture, type RenderRequest } from '../common/capture.ts';

type Feed = { stream: MediaStream; video: HTMLVideoElement; fps: number };
const feeds = new Map<string, Feed>();
let generation = -1;
let last: Uint8ClampedArray | undefined;

async function sources(ids: string[], fps: number): Promise<void> {
  for (const [id, feed] of feeds) {
    if (!ids.includes(id) || feed.fps !== fps || !feed.stream.active) {
      feed.stream.getTracks().forEach(t => t.stop());
      feed.video.srcObject = null;
      feeds.delete(id);
    }
  }
  for (const id of ids) {
    if (feeds.has(id)) continue;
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
      feeds.set(id, { stream, video, fps });
    } catch (error) {
      stream.getTracks().forEach(t => t.stop());
      throw error;
    }
  }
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
function canvas(key: string, w: number, h: number) {
  const existing = buffers.get(key);
  if (existing && existing.width === w && existing.height === h) return existing;
  const surface = new OffscreenCanvas(w, h);
  buffers.set(key, surface);
  return surface;
}

async function draw(request: RenderRequest): Promise<Picture | null> {
  const { tiles, crop, purpose, side, masks, allowed } = request;
  const videos = tiles.map(tile => {
    const feed = feeds.get(tile.id);
    if (!feed?.stream.active || feed.stream.getVideoTracks()[0]?.muted || feed.video.readyState < 2) throw new Error('no_frames');
    return feed.video;
  });
  const at = Date.now();
  const bounds = tiles.map(({ bounds: b }, i) => purpose === 'motion'
    ? { x: 0, y: 0, width: videos[i].videoWidth, height: videos[i].videoHeight } : b);
  const area = crop ?? extent(bounds);
  const density = Math.max(...bounds.map((b, i) => Math.min(videos[i].videoWidth / b.width, videos[i].videoHeight / b.height)));
  const scale = Math.min(density, side / Math.max(area.width, area.height));
  const desktop = purpose === 'desktop' ? desktopLayout(
    videos.map(v => ({ width: v.videoWidth, height: v.videoHeight })), side) : undefined;
  const width = desktop?.width ?? Math.max(1, Math.round(area.width * scale));
  const height = desktop?.height ?? Math.max(1, Math.round(area.height * scale));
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
      if (allowed) {
        ctx.beginPath();
        for (const r of allowed) {
          const b = withinView(r, source, view);
          ctx.rect(Math.ceil(b.x), Math.ceil(b.y), Math.max(0, Math.floor(b.width) - 2), Math.max(0, Math.floor(b.height) - 2));
        }
        ctx.clip();
      }
      ctx.drawImage(videos[i], view.x, view.y, view.width, view.height);
      for (const r of masks) {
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
  const blob = await surface.convertToBlob({ type: purpose === 'control' ? 'image/png' : 'image/jpeg',
    quality: purpose === 'motion' ? .72 : .84 });
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(blob);
  });
  return { width, height, at, data, change, views: desktop?.views };
}

export function installCapture() {
  ipcRenderer.on(MEDIA_REQUEST, async (_event, n: number, request: RenderRequest | { ids: string[]; fps: number }) => {
    try {
      const result = 'ids' in request ? await sources(request.ids, request.fps) : await draw(request);
      ipcRenderer.send(MEDIA_REPLY, n, result);
    } catch (error) {
      ipcRenderer.send(MEDIA_REPLY, n, null, error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'permission_denied' : 'capture_failed');
    }
  });
}
