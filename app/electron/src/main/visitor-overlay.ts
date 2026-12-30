// The window of a small dragon that looks in: `stack.html#/visitor` in a bottom corner of her display's visible frame, on the side away
// from her, there until the page says it has gone.
import type { VisitorState } from '../../../../protocol/ui-bridge/desktop.mts';
import type { Box } from '../common/c3.ts';
import type { ScreenInfo } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { InteractiveOverlay, type OverlayOptions } from './interactive-overlay.ts';
import type { PageOps } from './ops/context.ts';
import { watch } from './ops/events.ts';

/** In DIP. */
const SIZE = { w: 200, h: 240 };

/** No `presses`: a press elsewhere leaves it. */
interface VisitorOverlayOptions extends Omit<OverlayOptions, 'presses'> {
  screens(): ScreenInfo[];
  figure(): Box | null;
  /** Its switch is on, she is on the desktop and no full-screen app is in front. */
  welcome(): boolean;
}

export class VisitorOverlayWindow extends InteractiveOverlay<VisitorOverlayOptions> {
  private readonly states = new PushSource('state');

  get open(): boolean { return this.visible !== null; }
  /** The user's typing stays with the app in front. */
  protected override get keyed(): boolean { return false; }

  come(who: number): void {
    const figure = this.o.figure(), v = this.underFoot(figure, this.o.screens())?.visibleFrame;
    if (!v || this.open || !this.o.welcome()) return;
    const her = figure && this.o.fromC3(figure), side = her && her.x + her.w / 2 > v.x + v.w / 2 ? 'left' : 'right';
    const k = this.scale(v), w = SIZE.w * k;
    this.states.send({ who, side } satisfies VisitorState);
    const win = this.window();
    this.visible = { x: side === 'left' ? v.x : v.x + v.w - w, y: v.y, w, h: SIZE.h * k };
    this.show(win, this.visible);
  }

  /** She left, or the switch went off. */
  changed(): void { if (this.open && !this.o.welcome()) this.end(); }

  protected ops(): PageOps {
    return {
      'visitor.onState': watch('visitor.onState', this.states),
      'visitor.gone': () => {
        this.end();
        return null;
      },
    };
  }

  /** A page that is gone or hung. */
  protected cancel(): void { this.end(); }

  protected end(): void {
    this.visible = null;
    this.release();
  }
}
