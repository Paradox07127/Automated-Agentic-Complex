// The desktop shared from the helper's display captures (desktop.start), which leave out her window and the refused ones. The media page
// decodes each display's key frames and composes, masks and samples them as it does Chromium's display tracks.
import type { Rect } from '../../common/attention.ts';
import { PUSHED_FEED, type MediaReader, type MotionRequest, type SourceTile, type VideoPicture } from '../../common/capture.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { slip } from '../log.ts';

interface DisplayPage extends MediaReader {
  /** Draws one display's key frame on its feed, or ends the feed (null); resolves once it is drawn. */
  push(id: string, frame: VideoPicture | null): Promise<void>;
}

interface Ports {
  page: DisplayPage;
  helper: HelperPort;
  /** Each display's CGDirectDisplayID, its bounds in capture coordinates and its longer side in points. */
  screens(): { id: number; bounds: Rect; points: number }[];
  log(line: string): void;
}

type Feed = { drawn?: number[]; latest?: VideoPicture; busy?: boolean };
type Capture = { displays: number[]; fps: number; exclude: number[]; first?: PromiseWithResolvers<void> };

const FIRST_FRAME_MS = 5000;

export class HelperDisplays implements MediaReader {
  private readonly p: Ports;
  private wanted: Capture | null = null;
  private change = 0;
  private stopping?: Promise<unknown>;
  /** The windows the captures are to leave out, sorted. */
  private leave: number[] = [];
  /** When the capture last moved, in ms since the epoch; Infinity while it moves. */
  private moved = Infinity;
  /** A display id can be reused while a previous feed's last picture is still being drawn. */
  private readonly feeds = new Map<number, Feed>();
  /** Called after each picture is drawn, with its feed's id and when it was captured. */
  drawn: ((id: string, at: number) => void) | null = null;

  constructor(p: Ports) { this.p = p; }

  async displays(): Promise<SourceTile[]> {
    return this.p.screens().map(s => ({ ...s, id: PUSHED_FEED + s.id }));
  }

  async sources(ids: string[], fps: number, sharing: number | null, motion: string | null) {
    const displays = ids.filter(id => id.startsWith(PUSHED_FEED)).map(id => Number(id.slice(PUSHED_FEED.length)));
    if (!displays.length) {
      this.stopDesktop();
      return this.p.page.sources(ids, fps, sharing, motion);
    }
    const change = ++this.change;
    // Only the stop answer guarantees that no more frames of the previous share can arrive.
    await Promise.all([this.p.page.sources(ids, fps, sharing, motion), this.stopping]);
    if (change === this.change) await this.capture(displays, fps);
  }

  read(request: Parameters<MediaReader['read']>[0]) { return this.p.page.read(request); }

  motion(request: MotionRequest) { return this.p.page.motion(request); }

  get changed() { return this.p.page.changed; }
  set changed(told) { this.p.page.changed = told; }

  dispose() {
    this.stopDesktop();
    this.p.page.dispose();
  }

  /** The last picture drawn is the screen as it is from then on; Infinity while the capture moves or a newer one is being drawn. */
  steady(): number {
    return [...this.feeds.values()].some(f => f.busy) ? Infinity : this.moved;
  }

  /** Has the helper hand out the displays once more, also when they stand still. */
  refresh() {
    const w = this.wanted;
    if (w && this.ready()) void this.capture(w.displays, w.fps, true).catch(slip);
  }

  /** Those of `windowIds` that every shared display's picture leaves out. Other windows to leave out move the captures onto them,
   *  and so does one left out that is among `shown`, the windows that may show. One that has closed does not. */
  uncaptured(windowIds: number[], shown: number[]): number[] {
    const w = this.wanted;
    if (!w || !windowIds.every(id => w.exclude.includes(id)) || w.exclude.some(id => shown.includes(id))) {
      this.leave = [...new Set(windowIds)].sort((a, b) => a - b);
    }
    if (!w) return [];
    if (JSON.stringify(w.exclude) !== JSON.stringify(this.leave)) void this.capture(w.displays, w.fps).catch(slip);
    return windowIds.filter(windowId => w.displays.every(id => this.feeds.get(id)?.drawn?.includes(windowId)));
  }

  event(name: string, data: Record<string, unknown>) {
    const id = data.display_id;
    if (typeof id !== 'number') return;
    const feed = this.feeds.get(id);
    if (!feed) return;
    if (name === 'desktop.ended') {
      this.p.log(`LIVE desktop ended display=${id}`);
      return this.fail();
    }
    const { avc, width, height, captured_at: at, excluded } = data;
    if (name !== 'desktop.video' || typeof avc !== 'string' || typeof width !== 'number' || typeof height !== 'number'
        || typeof at !== 'number' || !Array.isArray(excluded)
        || !excluded.every(x => typeof x === 'number')) return;
    feed.latest = { avc, width, height, at: at * 1000, excluded };
    if (!feed.busy) void this.forward(id, feed);
  }

  private async capture(displays: number[], fps: number, force = false) {
    const exclude = this.leave, w = this.wanted;
    if (!force && w && JSON.stringify([w.displays, w.fps, w.exclude]) === JSON.stringify([displays, fps, exclude])) return;
    w?.first?.reject(new Error('capture_failed'));
    const wanted: Capture = this.wanted = { displays, fps, exclude };
    this.moved = Infinity;
    for (const id of this.feeds.keys()) if (!displays.includes(id) || fps !== w?.fps) this.feeds.delete(id);
    for (const id of displays) if (!this.feeds.has(id)) this.feeds.set(id, {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const r = await this.p.helper.request('desktop.start', { displays, ...(exclude.length && { exclude }), max_fps: fps });
      if (this.wanted !== wanted) return;
      this.moved = Date.now();
      if (!r.ok) {
        this.p.log(`LIVE desktop.start failed displays=${displays} code=${r.error.code}`);
        throw new Error(r.error.code === 'permission_denied' ? 'permission_denied' : 'capture_failed');
      }
      if (this.ready()) return;
      const first = wanted.first = Promise.withResolvers<void>();
      timer = setTimeout(() => {
        this.p.log('LIVE desktop no first picture');
        first.reject(new Error('capture_failed'));
      }, FIRST_FRAME_MS);
      await first.promise;
      wanted.first = undefined;
    } catch (error) {
      if (this.wanted === wanted) this.fail();
      throw error;
    } finally { clearTimeout(timer); }
  }

  private ready() { return this.wanted?.displays.every(id => this.feeds.get(id)?.drawn); }

  /** One picture in flight per display; a newer one replaces any still waiting. */
  private async forward(id: number, feed: Feed) {
    feed.busy = true;
    try {
      while (feed.latest) {
        const picture = feed.latest;
        feed.latest = undefined;
        await this.p.page.push(PUSHED_FEED + id, picture);
        if (this.feeds.get(id) !== feed) return;
        feed.drawn = picture.excluded;
        if (this.wanted?.first && this.ready()) this.wanted.first.resolve();
        if (!feed.latest) this.drawn?.(PUSHED_FEED + id, picture.at);
      }
    } catch (error) {
      if (this.feeds.get(id) !== feed) return;
      this.p.log(`LIVE desktop picture failed display=${id} error=${error instanceof Error ? error.message : 'unknown'}`);
      slip(error);
      this.fail();
    } finally { feed.busy = false; }
  }

  /** A capture ended or moving it failed: each feed ends, so that the share fails instead of keeping an old picture. */
  private fail() {
    const displays = this.wanted?.displays ?? [];
    this.stopDesktop();
    for (const id of displays) void this.p.page.push(PUSHED_FEED + id, null).catch(() => {});
  }

  stopDesktop() {
    this.change++;
    if (!this.wanted) return;
    this.wanted.first?.reject(new Error('capture_failed'));
    this.wanted = null;
    this.feeds.clear();
    this.stopping = this.stop();
  }

  /** A stop that waited too long behind slow starts is cancelled and leaves the capture running; a helper that answers none is restarted. */
  private async stop() {
    for (;;) {
      const r = await this.p.helper.request('desktop.stop');
      if (r.ok || r.error.code !== 'helper_timeout') return;
    }
  }
}
