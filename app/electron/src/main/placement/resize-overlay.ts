// 调整大小's window: `stack.html#/resize` in a transparent overlay over the visible frame of the screen under her foot, shown
// without taking the front app. Only the panel the page reports takes the pointer; Esc and a press outside it cancel; Return
// reaches the page, whose number boxes keep their own and which finishes otherwise. Only this page gets the `resize.*` ops.
// Frames are in the placement space (y up) unless named DIP or page.
import { i18n } from '../../common/i18n.ts';
import { ResizeMode } from '../../common/avatar-resize.ts';
import { BridgeFailure, type Handler } from '../../common/bridge.ts';
import { placementToCss } from '../../common/desktop-layout.ts';
import type { PageSession } from '../../common/page.ts';
import { PushSource } from '../../common/push.ts';
import { finite, InteractiveOverlay, type OverlayOptions } from '../interactive-overlay.ts';
import { watch } from '../ops/events.ts';
import type { AvatarPlacer } from './controller.ts';

/** Where resize mode starts and where its values go. */
export type ResizeTarget = Pick<AvatarPlacer, 'resizeStart' | 'resizePreview' | 'resizeGround' | 'resizeCommit' | 'followResize'>;

export interface ResizeOverlayOptions extends OverlayOptions {
  /** `stack.html#/resize`. */
  url: string;
  target: ResizeTarget;
}

const ACTIONS = ['restoreDefault', 'done', 'cancel'] as const;

export class ResizeOverlayWindow extends InteractiveOverlay<ResizeOverlayOptions> {
  /** `resize.onState`: her frame in the page, the scale and her standing line; the last one replayed to a new page. */
  readonly states = new PushSource('state');
  private mode: ResizeMode | null = null;
  private fullscreen = false;

  get open(): boolean { return this.mode !== null; }

  /** False when there is no frame of hers to start on. */
  begin(): boolean {
    if (this.mode) return true;
    const start = this.o.target.resizeStart();
    if (!start) return false;
    const win = this.window();
    this.visible = start.visible;
    this.fullscreen = start.fullscreen;
    // The line is in points, as the page and the renderer take it.
    this.mode = new ResizeMode(start.frame, start.scale, start.maximumScale, start.ground, start.visible.h / this.scale(), {
      onScaleChange: (scale, frame) => this.o.target.resizePreview(scale, frame),
      onGroundChange: (ground) => this.o.target.resizeGround(ground),
      onCommit: (scale, frame, ground) => this.o.target.resizeCommit(scale, frame, ground),
      onFinish: () => this.end(),
    });
    this.o.target.followResize((foot) => {
      const m = this.mode;
      if (!m) return;
      m.frame = { ...m.frame, x: foot.x - m.frame.w / 2, y: foot.y };
      this.push();
    });
    this.push();
    this.show(win, start.visible);
    return true;
  }

  protected ops(): Record<string, Handler<PageSession>> {
    const editing = (): ResizeMode => {
      if (!this.mode) throw new BridgeFailure('failed', i18n.t('appMain:resize.ended'));
      return this.mode;
    };
    return {
      'resize.onState': watch('resize.onState', this.states),
      'resize.set': ([scale]) => {
        if (!finite(scale)) throw new BridgeFailure('invalid_args', 'scale: finite, kept in 0.5–2');
        editing().set(scale as number);
        this.push();
        return null;
      },
      'resize.setGround': ([ground]) => {
        if (!finite(ground)) throw new BridgeFailure('invalid_args', 'ground: finite page points, kept within a third of the visible frame of its bottom');
        editing().setGround(ground as number);
        this.push();
        return null;
      },
      'resize.act': ([name]) => {
        if (!(ACTIONS as readonly unknown[]).includes(name)) throw new BridgeFailure('invalid_args', ACTIONS.join(' | '));
        editing()[name as (typeof ACTIONS)[number]]();
        this.push();
        return null;
      },
    };
  }

  protected key(name: string): boolean {
    if (name !== 'Escape') return false;
    this.cancel();
    return true;
  }

  protected cancel(): void {
    this.mode?.cancel();
  }

  /** Her frame and standing line in the top-left space of the visible frame (CSS px), whether the viewport is fullscreen, and
   *  the largest whole percent of her size it shows. */
  private push(): void {
    const m = this.mode, v = this.visible;
    if (!m || !v) return;
    const k = this.scale(v), f = placementToCss(m.frame, k), vis = placementToCss(v, k);
    // The epsilon keeps a product like 1.15 × 100 = 114.999… on its whole percent.
    this.states.send({ frame: { x: f.x - vis.x, y: vis.y + vis.h - (f.y + f.h), width: f.w, height: f.h }, scale: m.scale,
      ground: m.ground, fullscreen: this.fullscreen, maxPercent: Math.floor(m.maximumScale * 100 + 1e-9) });
  }

  /** Leaves resize mode without committing or reverting and destroys the transient overlay window. */
  protected end(): void {
    this.mode = null;
    this.o.target.followResize(null);
    this.release();
  }
}
