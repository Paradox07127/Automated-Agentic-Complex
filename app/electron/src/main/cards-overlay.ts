// 桌面打牌's window: `stack.html#/cards` in a transparent overlay over the visible frame of the display under her foot, there
// from `start()` until `close()`. The page draws the user's hand at the bottom of the screen and the keys, and plays the game
// through agentd itself; clicks pass through all of it but the keys it reports. A press elsewhere is the app's under it and
// leaves the window up. `seat()` tells the page where she sits, `faces()` the room's card art. Frames are in the placement
// space (y up) unless named page.
import type { Handler } from '../common/bridge.ts';
import type { Box } from '../common/c3.ts';
import { placementToCss } from '../common/desktop-layout.ts';
import type { PageSession } from '../common/page.ts';
import { type Rect, type ScreenInfo, screenUnderFoot } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { InteractiveOverlay, type OverlayOptions, type Region } from './interactive-overlay.ts';
import { watch } from './ops/events.ts';

/** `cards.onSeat`: where the renderer draws her, in the page (CSS px, top-left origin). */
export interface CardsSeat {
  /** Her head; the page puts her HP over it. */
  head: Region;
  /** Her cards on the table; the page puts her points under them. */
  hand: Region;
}

export type Suit = 'spades' | 'hearts' | 'diamonds' | 'clubs';

/** `cards.onFaces`: the game's 2D cards from the room package (its cards.json `face2d`), each image a URL the page loads. The
 *  page draws a face as `face`, then the card's `suit` image, then its `rank` image's alpha in `rankColor`; a back as `back`. */
export interface CardFaces {
  /** The game's card in px: the page draws its cards in this proportion. */
  size: [number, number];
  face: string;
  back: string;
  /** By rank, '1' to '13'. */
  rank: Record<string, string>;
  /** By suit, then rank. */
  suit: Record<Suit, Record<string, string>>;
  /** By suit: RGBA, 0 to 1. */
  rankColor: Record<Suit, [number, number, number, number]>;
}

/** No `presses`: a press outside the keys must not take the table down. */
export interface CardsOverlayOptions extends Omit<OverlayOptions, 'presses'> {
  /** `stack.html#/cards`. */
  url: string;
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none (the main display is used then). */
  figure(): Box | null;
}

export class CardsOverlayWindow extends InteractiveOverlay<CardsOverlayOptions> {
  /** `cards.onSeat`: the last seat replayed to a new page; each close drops it. */
  private seats = new PushSource('seat');
  /** `cards.onFaces`: the open room's card art, replayed to a new page; each close drops it. */
  private cardFaces = new PushSource('faces');
  private shown = false;

  get open(): boolean { return this.shown; }

  /** Tells the page where she sits; until the first one it shows her HP and points in a plate by the keys. */
  seat(seat: CardsSeat): void {
    this.seats.send(seat);
  }

  /** Gives the page the game's card art; until then it draws its own cards. */
  faces(faces: CardFaces): void {
    this.cardFaces.send(faces);
  }

  /** Shows the table over the display under her foot; already open, it stays where it is. */
  start(): void {
    if (this.shown) return;
    const screen = this.screen();
    if (!screen) return;
    const win = this.window();
    this.shown = true;
    this.visible = screen.visibleFrame;
    this.show(win, screen.visibleFrame);
  }

  /** While open, covers the visible frame of the display under her foot as the displays are now. */
  place(): void {
    const screen = this.shown ? this.screen() : undefined;
    if (!screen || !this.win) return;
    this.visible = screen.visibleFrame;
    this.win.setBounds(this.o.toDip(screen.visibleFrame));
  }

  /** A placement space rect in the page (CSS px, top-left origin); null while closed. */
  toPage(r: Rect): Region | null {
    const v = this.visible;
    if (!v) return null;
    const c = placementToCss({ x: r.x - v.x, y: v.y + v.h - (r.y + r.h), w: r.w, h: r.h }, this.scale(v));
    return { x: c.x, y: c.y, width: c.w, height: c.h };
  }

  private screen(): ScreenInfo | undefined {
    const screens = this.o.screens(), figure = this.o.figure();
    return figure ? screenUnderFoot(this.o.fromC3(figure), screens) : screens[0];
  }

  /** Takes the window down; the game stays in agentd. */
  close(): void {
    this.end();
  }

  protected ops(): Record<string, Handler<PageSession>> {
    return { 'cards.onSeat': watch('cards.onSeat', this.seats), 'cards.onFaces': watch('cards.onFaces', this.cardFaces) };
  }

  protected key(): boolean {
    return false;
  }

  /** A page that is gone or hung. */
  protected cancel(): void {
    this.end();
  }

  protected end(): void {
    this.shown = false;
    this.visible = null;
    this.seats = new PushSource('seat');
    this.cardFaces = new PushSource('faces');
    this.release();
  }
}
