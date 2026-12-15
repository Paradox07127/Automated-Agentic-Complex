// Her annotations' window: `stack.html#/annotate` in a transparent overlay over the visible frame of the screen under her
// foot, there only while she has annotations up. Clicks pass through all of it but each annotation's close button, which the
// page reports; a press inside a box still reaches the app under it and is told to agentd. An annotation on a window follows
// it on a `windows.list` poll and goes with it. Frames are in the placement space (y up) unless named page.
import { BridgeFailure, type Handler } from '../common/bridge.ts';
import type { HelperY } from '../common/attention.ts';
import { type Annotation, type AnnotationStyle, boxAt, pageAnnotation, placeAnnotations, pointerStart } from '../common/annotations.ts';
import type { Box } from '../common/c3.ts';
import type { PageSession } from '../common/page.ts';
import { type Point, type ScreenInfo, screenUnderFoot } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { type RawWindow, readWindows } from '../common/surfaces.ts';
import type { HelperReply } from './helper/client.ts';
import { InteractiveOverlay, type OverlayOptions } from './interactive-overlay.ts';
import { watch } from './ops/events.ts';

export type GoneReason = 'user' | 'window_gone' | 'overlay_lost';

export interface AnnotationOverlayOptions extends OverlayOptions {
  /** `stack.html#/annotate`. */
  url: string;
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none. It picks the screen and starts a pointer without `from`. */
  figure(): Box | null;
  helper: { request(op: string, params?: Record<string, unknown>): Promise<HelperReply> } | null;
  helperY: HelperY;
  mainHeight(): number;
  /** An annotation the user closed, whose window went or whose page was lost, already off the list. */
  onGone(id: string, reason: GoneReason): void;
  /** The user's mouse presses (the helper's `input.watch`), at the pointer in C3 global points, until the returned
   *  function is called. */
  mouseDowns(listener: (at: Point) => void): () => void;
  /** The user pressed inside the box `id`. */
  onPressed(id: string): void;
}

/** The `windows.list` poll while an annotation hangs on a window. */
const WINDOW_POLL_MS = 250;

export class AnnotationOverlayWindow extends InteractiveOverlay<AnnotationOverlayOptions> {
  /** `annotate.onState`: the annotations in the page; the last one replayed to a new page. */
  readonly states = new PushSource('state');
  private list: Annotation[] = [];
  private style: AnnotationStyle | null = null;
  /** The last `windows.list`; null before one. */
  private windows: RawWindow[] | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  /** Ends the press listening, while the window is up. */
  private unlisten: (() => void) | null = null;

  get open(): boolean { return this.list.length > 0; }

  /** Replaces the annotations and the style they are drawn in; an empty list takes the window down. */
  set(list: Annotation[], style: AnnotationStyle | null = null): void {
    this.list = [...list];
    this.style = style;
    if (!this.open) {
      this.end();
      return;
    }
    if (!this.win) {
      const screens = this.o.screens(), figure = this.o.figure();
      const screen = figure ? screenUnderFoot(this.o.fromC3(figure), screens) : screens[0];
      if (!screen) return;
      const win = this.window();
      this.visible = screen.visibleFrame;
      this.push();
      this.show(win, screen.visibleFrame);
      this.unlisten = this.o.mouseDowns((at) => this.pressedAt(at));
    } else {
      this.push();
    }
    const onWindows = this.list.some((a) => a.window_id !== undefined);
    if (onWindows && !this.poll) {
      this.poll = setInterval(() => void this.readWindows(), WINDOW_POLL_MS);
      void this.readWindows();
    } else if (!onWindows) {
      this.stopPoll();
    }
  }

  protected ops(): Record<string, Handler<PageSession>> {
    return {
      'annotate.onState': watch('annotate.onState', this.states),
      'annotate.dismiss': ([id]) => {
        if (typeof id !== 'string') throw new BridgeFailure('invalid_args', 'id: string');
        this.remove([id], 'user');
        return null;
      },
    };
  }

  protected key(): boolean {
    return false;
  }

  /** A page that is gone or hung. */
  protected cancel(): void {
    const lost = this.list;
    this.end();
    for (const a of lost) this.o.onGone(a.id, 'overlay_lost');
  }

  /** Drops the annotations, stops the polls and destroys the window. */
  protected end(): void {
    this.list = [];
    this.windows = null;
    this.stopPoll();
    this.unlisten?.();
    this.unlisten = null;
    this.release();
  }

  /** A press at C3 point `at`: the box under it, if any, is told; the press itself is the app's. */
  private pressedAt(at: Point): void {
    const box = boxAt(placeAnnotations(this.list, this.windows).placed, { x: at.x, y: this.o.helperY(at.y, 0, this.o.mainHeight()) });
    if (box) this.o.onPressed(box.id);
  }

  /** One `windows.list` poll step; tests drive it. */
  async readWindows(): Promise<void> {
    const helper = this.o.helper;
    if (!helper || this.polling) return;
    this.polling = true;
    let reply: HelperReply;
    try {
      reply = await helper.request('windows.list', { layer0_only: true, include_titles: false });
    } finally {
      this.polling = false;
    }
    if (!reply.ok || !this.open) return;
    this.windows = readWindows(reply.result);
    const { gone } = placeAnnotations(this.list, this.windows);
    if (gone.length > 0) this.remove(gone, 'window_gone');
    else this.push();
  }

  private remove(ids: string[], reason: GoneReason): void {
    const removed = this.list.filter((a) => ids.includes(a.id));
    if (removed.length === 0) return;
    this.list = this.list.filter((a) => !ids.includes(a.id));
    if (this.open) this.push();
    else this.end();
    for (const a of removed) this.o.onGone(a.id, reason);
  }

  private stopPoll(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  /** The placed annotations in the top-left space of the visible frame (CSS px). */
  private push(): void {
    const v = this.visible;
    if (!v) return;
    const space = { helperY: this.o.helperY, mainHeight: this.o.mainHeight(), fromC3: this.o.fromC3, visible: v, scale: this.scale(v) };
    const figure = this.o.figure(), start = figure && pointerStart(figure, space.helperY, space.mainHeight);
    const annotations = placeAnnotations(this.list, this.windows, start).placed.map((a) => pageAnnotation(a, space));
    this.states.send({ annotations, ...(this.style && { style: this.style }) });
  }
}
