// The downloads window: `stack.html#/downloads` in the bottom right corner of the main display's visible frame, there while
// something is listed. It keeps out of the way of a full-screen app and of the setup guide, which shows its own downloads.
import type { DownloadItem } from '../../../../protocol/ui-bridge/desktop.mts';
import { type Rect, sameRect, type ScreenInfo } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { InteractiveOverlay, type OverlayOptions } from './interactive-overlay.ts';
import { watch } from './ops/events.ts';
import type { PageOps } from './ops/context.ts';

/** In DIP; the page stands its card at the bottom right of it. */
const SIZE = { w: 360, h: 420 };
const LOOK_MS = 1000;

/** No `presses`: a press elsewhere leaves it. */
interface DownloadsOverlayOptions extends Omit<OverlayOptions, 'presses'> {
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** A full-screen app or the setup guide is in front. */
  quiet(): boolean;
  cancel(id: string): Promise<void>;
  close(): void;
  openMain(route: string): void;
}

export class DownloadsOverlayWindow extends InteractiveOverlay<DownloadsOverlayOptions> {
  private readonly states = new PushSource('state');
  private look: ReturnType<typeof setInterval> | null = null;

  get open(): boolean { return this.visible !== null; }
  /** Its card, for her panels to keep off, as `visible` is. */
  occupied(): Rect[] {
    const v = this.visible, k = this.scale();
    return v ? this.regions.map((r) => ({ x: v.x + r.x * k, y: v.y + v.h - (r.y + r.height) * k, w: r.width * k, h: r.height * k })) : [];
  }
  /** The user's typing stays with the app in front. */
  protected override get keyed(): boolean { return false; }

  list(items: DownloadItem[]): void {
    this.states.send(items);
    if (items.length === 0) return this.stop();
    this.look ??= setInterval(() => this.place(), LOOK_MS);
    this.place();
  }

  private place(): void {
    const v = this.o.quiet() ? undefined : this.o.screens()[0]?.visibleFrame;
    if (!v) return this.end();
    const k = this.scale(v), w = Math.min(SIZE.w * k, v.w), h = Math.min(SIZE.h * k, v.h);
    const at: Rect = { x: v.x + v.w - w, y: v.y, w, h };
    if (this.visible && sameRect(this.visible, at)) return;
    const open = this.open, win = this.window();
    this.visible = at;
    if (open) win.setBounds(this.o.toDip(at));
    else this.show(win, at);
  }

  protected ops(): PageOps {
    return {
      'downloads.onList': watch('downloads.onList', this.states),
      'downloads.cancel': async ([id]) => {
        await this.o.cancel(String(id));
        return null;
      },
      'downloads.close': () => {
        this.o.close();
        return null;
      },
      'window.openMain': ([route]) => {
        this.o.openMain(String(route));
        return null;
      },
    };
  }

  override stop(): void {
    if (this.look) clearInterval(this.look);
    this.look = null;
    this.end();
  }

  /** A page that is gone or hung. */
  protected cancel(): void { this.stop(); }

  protected end(): void {
    this.visible = null;
    this.release();
  }
}
