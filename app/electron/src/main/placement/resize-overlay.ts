import { i18n } from '../../common/i18n.ts';
import { ResizeMode, SCALE_MAX } from '../../common/avatar-resize.ts';
import { BridgeFailure, type Handler } from '../../common/bridge.ts';
import { placementToCss } from '../../common/desktop-layout.ts';
import type { PageSession } from '../../common/page.ts';
import { PushSource } from '../../common/push.ts';
import { finite, InteractiveOverlay, type OverlayOptions } from '../interactive-overlay.ts';
import { watch } from '../ops/events.ts';
import type { AvatarPlacer } from './controller.ts';

type ResizeTarget = Pick<AvatarPlacer, 'resizeStart' | 'resizePreview' | 'resizeGround' | 'resizeCommit' | 'followResize'>;

interface ResizeOverlayOptions extends OverlayOptions {
  url: string;
  target: ResizeTarget;
}

const ACTIONS = ['restoreDefault', 'done', 'cancel'] as const;

export class ResizeOverlayWindow extends InteractiveOverlay<ResizeOverlayOptions> {
  readonly states = new PushSource('state');
  private mode: ResizeMode | null = null;

  get open(): boolean { return this.mode !== null; }

  begin(): boolean {
    if (this.mode) return true;
    const start = this.o.target.resizeStart();
    if (!start) return false;
    const win = this.window();
    this.visible = start.visible;
    // The line is in points, as the page and the renderer take it.
    this.mode = new ResizeMode(start.frame, start.scale, start.ground, start.visible.h / this.scale(), {
      onScaleChange: (scale) => this.o.target.resizePreview(scale),
      onGroundChange: (ground) => this.o.target.resizeGround(ground),
      onCommit: (scale, _frame, ground) => this.o.target.resizeCommit(scale, ground),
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
        if (!finite(ground)) throw new BridgeFailure('invalid_args', 'ground: finite page points, kept within her line\'s limits');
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

  private push(): void {
    const m = this.mode, v = this.visible;
    if (!m || !v) return;
    const k = this.scale(v), f = placementToCss(m.frame, k), vis = placementToCss(v, k);
    this.states.send({ frame: { x: f.x - vis.x, y: vis.y + vis.h - (f.y + f.h), width: f.w, height: f.h }, scale: m.scale,
      ground: m.ground, minGround: m.groundMin, maxPercent: SCALE_MAX * 100 });
  }

  protected end(): void {
    this.mode = null;
    this.o.target.followResize(null);
    this.release();
  }
}
