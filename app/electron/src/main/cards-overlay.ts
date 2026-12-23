// 桌面打牌's window: `stack.html#/cards` in a transparent overlay over the visible frame of the display under her foot, there
// from `start()` until `stop()`. The page draws the user's hand at the bottom of the screen and the keys, and plays the game
// through agentd itself; clicks pass through all of it but the keys it reports. A press elsewhere is the app's under it and
// leaves the window up. `seat()` tells the page where she sits. Frames are in the placement space (y up) unless named page.
import type { CardsSeat } from '../../../../protocol/ui-bridge/desktop.mts';
import type { Handler } from '../common/bridge.ts';
import type { Box } from '../common/c3.ts';
import type { PageSession } from '../common/page.ts';
import { sameRect, type ScreenInfo } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { InteractiveOverlay, type OverlayOptions } from './interactive-overlay.ts';
import { watch } from './ops/events.ts';

/** No `presses`: a press outside the keys must not take the table down. */
interface CardsOverlayOptions extends Omit<OverlayOptions, 'presses'> {
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none (the main display is used then). */
  figure(): Box | null;
}

export class CardsOverlayWindow extends InteractiveOverlay<CardsOverlayOptions> {
  /** `cards.onSeat`: the last seat replayed to a new page; each close drops it. */
  private seats = new PushSource('seat');
  private shown = false;
  /** start()'s `gone`, until the window is down. */
  private gone: (() => void) | null = null;

  get open(): boolean { return this.shown; }

  /** Tells the page where she sits; until the first one it shows her HP and points in a plate by the keys. */
  seat(seat: CardsSeat): void {
    this.seats.send(seat);
  }

  /** Shows the table over the display under her foot; already open, it stays where it is. `gone` runs when the page is
   *  lost or hung and takes the window down, not on stop(). */
  start(gone: () => void): void {
    if (this.shown) return;
    const screen = this.screen();
    if (!screen) return;
    const win = this.window();
    this.shown = true;
    this.gone = gone;
    this.visible = screen.visibleFrame;
    this.show(win, screen.visibleFrame);
  }

  /** While open, covers the visible frame of the display under her foot as the displays are now. */
  place(): void {
    const screen = this.shown ? this.screen() : undefined;
    if (!screen || !this.win) return;
    if (this.visible && sameRect(this.visible, screen.visibleFrame)) return;
    this.visible = screen.visibleFrame;
    this.win.setBounds(this.o.toDip(screen.visibleFrame));
  }

  private screen(): ScreenInfo | undefined {
    return this.underFoot(this.o.figure(), this.o.screens());
  }

  protected ops(): Record<string, Handler<PageSession>> {
    return { 'cards.onSeat': watch('cards.onSeat', this.seats) };
  }

  protected key(): boolean { return false; }

  /** A page that is gone or hung. */
  protected cancel(): void {
    const gone = this.gone;
    this.end();
    gone?.();
  }

  protected end(): void {
    this.shown = false;
    this.gone = null;
    this.visible = null;
    this.seats = new PushSource('seat');
    this.release();
  }
}
