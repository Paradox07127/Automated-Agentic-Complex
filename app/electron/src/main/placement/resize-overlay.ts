// 调整大小's window: `stack.html#/resize` in a transparent overlay
// over the visible frame of the screen under her foot, shown without taking the front app. Only the four handles and the button
// bar the page reports take the pointer; Esc and a press outside them cancel, Return finishes. Only this page gets the
// `resize.*` ops. Frames are in the placement space (y up) unless named DIP or page.
import { i18n } from '../../common/i18n.ts';
import { type AvatarCorner, CORNERS, limitOf, ResizeMode } from '../../common/avatar-resize.ts';
import { BridgeFailure, type Handler } from '../../common/bridge.ts';
import { placementToCss } from '../../common/desktop-layout.ts';
import type { PageSession } from '../../common/page.ts';
import { PushSource } from '../../common/push.ts';
import { finite, InteractiveOverlay, type OverlayOptions } from '../interactive-overlay.ts';
import { watch } from '../ops/events.ts';
import type { AvatarPlacer } from './controller.ts';

/** Where resize mode starts and where its values go. */
export type ResizeTarget = Pick<AvatarPlacer, 'resizeStart' | 'resizePreview' | 'resizeCommit'>;

export interface ResizeOverlayOptions extends OverlayOptions {
  /** `stack.html#/resize`. */
  url: string;
  target: ResizeTarget;
}

const ACTIONS = ['restoreDefault', 'done', 'cancel'] as const;

export class ResizeOverlayWindow extends InteractiveOverlay<ResizeOverlayOptions> {
  /** `resize.onState`: her frame in the page, the scale, 最小 / 最大 and the dragged corner; the last one replayed to a new page. */
  readonly states = new PushSource('state');
  private mode: ResizeMode | null = null;

  get open(): boolean { return this.mode !== null; }

  protected get dragging(): boolean { return this.mode !== null && this.mode.dragging !== null; }

  /** False when there is no frame of hers to start on. */
  begin(): boolean {
    if (this.mode) return true;
    const start = this.o.target.resizeStart();
    if (!start) return false;
    const win = this.window();
    this.visible = start.visible;
    this.mode = new ResizeMode(start.frame, start.scale, start.maximumScale, {
      onScaleChange: (scale, frame) => this.o.target.resizePreview(scale, frame),
      onCommit: (scale, frame) => this.o.target.resizeCommit(scale, frame),
      onFinish: () => this.end(),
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
      'resize.drag': ([corner, dx, dy]) => {
        if (!(CORNERS as readonly unknown[]).includes(corner) || !finite(dx, dy)) {
          throw new BridgeFailure('invalid_args', `${CORNERS.join(' | ')}, dx, dy: finite page points, y down`);
        }
        const k = this.scale();
        editing().drag(corner as AvatarCorner, (dx as number) * k, -(dy as number) * k);
        this.push();
        return null;
      },
      'resize.endDrag': () => {
        editing().endDrag();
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
    if (name === 'Escape') this.cancel();
    else if (name === 'Enter') this.mode?.done();
    else return false;
    return true;
  }

  protected cancel(): void {
    this.mode?.cancel();
  }

  /** Her frame in the top-left space of the visible frame (CSS px). */
  private push(): void {
    const m = this.mode, v = this.visible;
    if (!m || !v) return;
    const k = this.scale(v), f = placementToCss(m.frame, k), vis = placementToCss(v, k);
    this.states.send({ frame: { x: f.x - vis.x, y: vis.y + vis.h - (f.y + f.h), width: f.w, height: f.h }, scale: m.scale,
      limit: limitOf(m.scale), dragging: m.dragging });
  }

  /** Leaves resize mode without committing or reverting and destroys the transient overlay window. */
  protected end(): void {
    this.mode = null;
    this.release();
  }
}
