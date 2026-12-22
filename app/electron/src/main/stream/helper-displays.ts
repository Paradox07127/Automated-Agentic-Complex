// The desktop shared from the helper's display captures (desktop.start), which leave out her window and the refused ones. The media page
// decodes each display's key frames and composes, masks and samples them as it does Chromium's display tracks.
import type { Rect } from '../../common/attention.ts';
import { PUSHED_FEED, type MediaReader, type MotionRequest, type SourceTile, type VideoPicture } from '../../common/capture.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';

interface DisplayPage extends MediaReader {
  /** Draws one display's key frame on its feed, or ends the feed (null); resolves once it is drawn. */
  push(id: string, frame: VideoPicture | null): Promise<void>;
}

interface Ports {
  page: DisplayPage;
  helper: HelperPort;
  /** Each display's CGDirectDisplayID and its bounds in capture coordinates. */
  screens(): { id: number; bounds: Rect }[];
  log(line: string): void;
}

type Frame = VideoPicture & { excluded: number[] };

const FIRST_FRAME_MS = 5000;

export class HelperDisplays implements MediaReader {
  private readonly p: Ports;
  private wanted: { displays: number[]; fps: number; exclude: number[] } | null = null;
  /** The windows the captures are to leave out, sorted. */
  private leave: number[] = [];
  /** The windows the picture on each display's feed leaves out. */
  private readonly drawn = new Map<number, number[]>();
  private readonly latest = new Map<number, Frame>();
  private readonly busy = new Set<number>();
  private readonly firsts = new Map<number, { resolve(): void; reject(error: Error): void }>();

  constructor(p: Ports) { this.p = p; }

  async displays(): Promise<SourceTile[]> {
    return this.p.screens().map(s => ({ id: PUSHED_FEED + s.id, bounds: s.bounds }));
  }

  async sources(ids: string[], fps: number, sharing: number | null, motion: string | null) {
    await this.p.page.sources(ids, fps, sharing, motion);
    await this.capture(ids.filter(id => id.startsWith(PUSHED_FEED)).map(id => Number(id.slice(PUSHED_FEED.length))), fps);
  }

  read(request: Parameters<MediaReader['read']>[0]) { return this.p.page.read(request); }

  motion(request: MotionRequest) { return this.p.page.motion(request); }

  dispose() {
    this.end();
    void this.p.helper.request('desktop.stop').catch(() => {});
    this.p.page.dispose();
  }

  /** Those of `windowIds` that every shared display's picture leaves out. Other windows to leave out move the captures onto them. */
  uncaptured(windowIds: number[]): number[] {
    this.leave = [...new Set(windowIds)].sort((a, b) => a - b);
    const w = this.wanted;
    if (!w) return [];
    if (JSON.stringify(w.exclude) !== JSON.stringify(this.leave)) void this.capture(w.displays, w.fps).catch(() => this.fail());
    return windowIds.filter(windowId => w.displays.every(id => this.drawn.get(id)?.includes(windowId)));
  }

  event(name: string, data: Record<string, unknown>) {
    const w = this.wanted, id = data.display_id;
    if (!w || typeof id !== 'number' || !w.displays.includes(id)) return;
    if (name === 'desktop.ended') {
      this.p.log(`LIVE desktop ended display=${id}`);
      return this.fail();
    }
    const { avc, width, height, captured_at: at, change_ratio: change, excluded } = data;
    if (name !== 'desktop.video' || typeof avc !== 'string' || typeof width !== 'number' || typeof height !== 'number'
        || typeof at !== 'number' || typeof change !== 'number' || !Array.isArray(excluded)
        || !excluded.every(x => typeof x === 'number')) return;
    this.latest.set(id, { avc, width, height, at: at * 1000, change, excluded });
    if (!this.busy.has(id)) void this.forward(id);
  }

  private async capture(displays: number[], fps: number) {
    const exclude = this.leave, w = this.wanted;
    if (w && JSON.stringify([w.displays, w.fps, w.exclude]) === JSON.stringify([displays, fps, exclude])) return;
    if (!displays.length) {
      this.end();
      await this.p.helper.request('desktop.stop');
      return;
    }
    const wanted = this.wanted = { displays, fps, exclude };
    for (const id of this.drawn.keys()) if (!displays.includes(id)) this.drawn.delete(id);
    const firsts = Promise.all(displays.filter(id => !this.drawn.has(id)).map(id => new Promise<void>((resolve, reject) => {
      this.firsts.get(id)?.reject(new Error('capture_failed'));
      this.firsts.set(id, { resolve, reject });
    })));
    firsts.catch(() => {});
    const r = await this.p.helper.request('desktop.start', { displays, ...(exclude.length && { exclude }), max_fps: fps });
    if (this.wanted !== wanted) return;
    if (!r.ok) {
      this.p.log(`LIVE desktop.start failed displays=${displays} code=${r.error.code}`);
      this.fail();
      throw new Error(r.error.code === 'permission_denied' ? 'permission_denied' : 'capture_failed');
    }
    this.p.log(`LIVE desktop displays=${displays} excluded=${JSON.stringify(r.result.excluded)}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => {
      this.p.log(`LIVE desktop no first picture displays=${displays}`);
      reject(new Error('capture_failed'));
    }, FIRST_FRAME_MS); });
    try { await Promise.race([firsts, late]); } finally { clearTimeout(timer); }
  }

  /** One picture in flight per display; a newer one replaces any still waiting. */
  private async forward(id: number) {
    this.busy.add(id);
    try {
      for (let frame = this.latest.get(id); frame; frame = this.latest.get(id)) {
        this.latest.delete(id);
        const { excluded, ...picture } = frame;
        await this.p.page.push(PUSHED_FEED + id, picture);
        if (!this.wanted?.displays.includes(id)) return;
        this.drawn.set(id, excluded);
        this.firsts.get(id)?.resolve();
        this.firsts.delete(id);
      }
    } catch (error) {
      this.p.log(`LIVE desktop picture failed display=${id} error=${error instanceof Error ? error.message : 'unknown'}`);
      this.fail();
    } finally { this.busy.delete(id); }
  }

  /** A capture ended or moving it failed: each feed ends, so that the share fails instead of keeping an old picture. */
  private fail() {
    const displays = this.wanted?.displays ?? [];
    this.end();
    for (const id of displays) void this.p.page.push(PUSHED_FEED + id, null).catch(() => {});
  }

  private end() {
    this.wanted = null;
    this.drawn.clear();
    this.latest.clear();
    for (const first of this.firsts.values()) first.reject(new Error('capture_failed'));
    this.firsts.clear();
  }
}
