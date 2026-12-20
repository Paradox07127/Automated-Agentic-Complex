// Her annotations' window: `stack.html#/annotate` in a transparent overlay over the visible frame of the display of her first
// annotation (the one under her foot until its window is read), there only while she has annotations up. Clicks pass through all of it but each annotation's close button, which the
// page reports; a press inside a box still reaches the app under it and is told to agentd. An annotation on a window follows
// it on a `windows.list` poll and goes with it. Frames are in the placement space (y up) unless named page.
import { BridgeFailure, type Handler } from '../common/bridge.ts';
import type { HelperY } from '../common/attention.ts';
import {
  type Annotation, boxAt, globalToPage, pageAnnotation, type PageSpace, placeAnnotations, pointerStart,
} from '../common/annotations.ts';
import type { Box } from '../common/c3.ts';
import type { PageSession, StreamEvent } from '../common/page.ts';
import { type Point, type Rect, type ScreenInfo, screenFor, screenUnderFoot } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { type RawWindow, readWindows } from '../common/surfaces.ts';
import type { HelperAnswer } from '../common/push-to-talk.ts';
import { InteractiveOverlay, type OverlayOptions } from './interactive-overlay.ts';
import { watch } from './ops/events.ts';
import { handleAnnotations } from './wiring.ts';
import type { AnnotationStyle } from '../../../../protocol/ui-bridge/annotations.mts';

export type GoneReason = 'user' | 'window_gone' | 'overlay_lost';

export interface AnnotationOverlayOptions extends OverlayOptions {
  /** `stack.html#/annotate`. */
  url: string;
  /** Match new inline text to a shared surface once, never on the window poll. */
  matchPage?(list: Annotation[], previous: Annotation[]): Annotation[];
  mayPlace?(window: RawWindow): boolean;
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none. It picks the screen and starts a pointer without `from`. */
  figure(): Box | null;
  helper: { request(op: string, params?: Record<string, unknown>): Promise<HelperAnswer> } | null;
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
  private hadText = false;
  private style: AnnotationStyle | null = null;
  /** The last `windows.list`; null before one. */
  private windows: RawWindow[] | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  /** Bumped by each `set`: a `windows.list` asked for before it is not applied. */
  private generation = 0;
  /** The display the window covers. */
  private screenId: number | null = null;
  /** Ends the press listening, while the window is up. */
  private unlisten: (() => void) | null = null;

  private textBoxes: Rect[] = [];
  private targets: Rect[] = [];

  /** Measured text, including inline reflow, and current targets in placement coordinates.
   * A flight path, press ring or fading stroke never makes the character walk. */
  occupied(): Rect[] { return this.open ? [...this.textBoxes, ...this.targets] : []; }

  protected cards(rects: Rect[]) {
    const v = this.visible;
    if (!v) return;
    const scale = this.scale(v);
    this.textBoxes = rects.flatMap(r => {
      const l = Math.max(0, r.x * scale), t = Math.max(0, r.y * scale);
      const right = Math.min(v.w, (r.x + r.w) * scale), bottom = Math.min(v.h, (r.y + r.h) * scale);
      if (right <= l || bottom <= t) return [];
      return [{ x: v.x + l, y: v.y + v.h - bottom, w: right - l, h: bottom - t }];
    });
  }

  get open(): boolean { return this.list.length > 0; }

  /** Only a canvas that has never displayed text can be treated as transparent.
   * The compositor may still hold an earlier label after the list changes. */
  get drawingWindow(): number | null {
    if (!this.open || this.hadText || !this.win || this.win.isDestroyed()) return null;
    const match = /^window:(\d+):\d+$/.exec(this.win.getMediaSourceId());
    const id = Number(match?.[1]);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  /** Load the transparent page while a visual action is being planned. Until a mark actually
   *  arrives it stays hidden, with no window polling, pointer timer or input subscription. */
  prepareAction(needed: boolean): void {
    if (this.open) return;
    if (needed) this.window();
    else if (this.win) this.end();
  }

  /** Replaces the annotations and the style they are drawn in; an empty list takes the window down. */
  set(list: Annotation[], style: AnnotationStyle | null = null): void {
    this.list = this.o.matchPage?.(list, this.list) ?? [...list];
    this.hadText ||= list.some(a => a.text !== undefined);
    this.style = style;
    this.generation += 1;
    if (!this.open) {
      this.end();
      return;
    }
    if (this.screenId === null) {
      const screen = this.screen();
      if (!screen) return;
      const win = this.window();
      this.visible = screen.visibleFrame;
      this.screenId = screen.id;
      this.push();
      this.show(win, screen.visibleFrame);
      this.unlisten = this.o.mouseDowns((at) => this.pressedAt(at));
    } else {
      this.push();
    }
    this.syncPoll();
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
    this.states.send({ annotations: [] });
    this.style = null;
    this.visible = null;
    this.regions = [];
    this.hadText = false;
    this.targets = [];
    this.textBoxes = [];
    this.windows = null;
    this.screenId = null;
    this.stopPoll();
    this.unlisten?.();
    this.unlisten = null;
    this.release();
  }

  /** A press at C3 point `at`: the box under it, if any, is told unless the press is on a close button; the press itself is
   *  the app's. */
  private pressedAt(at: Point): void {
    const p = { x: at.x, y: this.o.helperY(at.y, 0, this.o.mainHeight()) }, v = this.visible;
    const page = v && globalToPage({ ...p, w: 0, h: 0 }, this.space(v));
    if (page && this.regions.some((r) => page.x >= r.x && page.y >= r.y && page.x < r.x + r.width && page.y < r.y + r.height)) return;
    const box = boxAt(placeAnnotations(this.visibleMarks(), this.windows).placed, p);
    if (box) this.o.onPressed(box.id);
  }

  /** One `windows.list` poll step; tests drive it. */
  async readWindows(): Promise<void> {
    const helper = this.o.helper;
    if (!helper || this.polling) return;
    this.polling = true;
    const generation = this.generation;
    let reply: HelperAnswer;
    try {
      reply = await helper.request('windows.list', { layer0_only: true, include_titles: false });
    } finally {
      this.polling = false;
    }
    if (!reply.ok || !this.open) return;
    // A list set meanwhile may hang on a window this answer does not know yet.
    if (generation !== this.generation) return this.readWindows();
    this.windows = readWindows(reply.result);
    const { gone } = placeAnnotations(this.list, this.windows);
    if (gone.length > 0) this.remove(gone, 'window_gone');
    else this.push();
  }

  private remove(ids: string[], reason: GoneReason): void {
    const removed = this.list.filter((a) => ids.includes(a.id));
    if (removed.length === 0) return;
    this.list = this.list.filter((a) => !ids.includes(a.id));
    if (this.open) {
      this.push();
      this.syncPoll();
    } else {
      this.end();
    }
    for (const a of removed) this.o.onGone(a.id, reason);
  }

  /** The `windows.list` poll runs while an annotation hangs on a window. */
  private syncPoll(): void {
    const onWindows = this.list.some((a) => a.window_id !== undefined);
    if (onWindows && !this.poll) {
      this.poll = setInterval(() => void this.readWindows(), WINDOW_POLL_MS);
      void this.readWindows();
    } else if (!onWindows) {
      this.stopPoll();
    }
  }

  private stopPoll(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  private visibleMarks(): Annotation[] {
    if (!this.o.mayPlace || !this.windows) return this.list;
    return this.list.filter(a => {
      const owner = this.windows!.find(w => w.id === a.window_id);
      return !owner || this.o.mayPlace!(owner);
    });
  }

  /** The display of the first annotation placed, else the one under her foot. */
  private screen(): ScreenInfo | undefined {
    const screens = this.o.screens(), first = placeAnnotations(this.visibleMarks(), this.windows).placed[0];
    const r = first?.rect;
    const on = r && screenFor(this.o.fromC3({ ...r, y: this.o.helperY(r.y, r.h, this.o.mainHeight()) }), screens);
    if (on) return on;
    const figure = this.o.figure();
    return figure ? screenUnderFoot(this.o.fromC3(figure), screens) : screens[0];
  }

  private space(visible: Rect): PageSpace {
    return { helperY: this.o.helperY, mainHeight: this.o.mainHeight(), fromC3: this.o.fromC3, visible, scale: this.scale(visible) };
  }

  /** The placed annotations in the top-left space of the visible frame (CSS px), the window moved first to the display
   *  they are on. */
  private push(): void {
    const screen = this.win && this.screen();
    if (this.win && screen && screen.id !== this.screenId) {
      this.screenId = screen.id;
      this.visible = screen.visibleFrame;
      this.regions = [];
      this.win.setBounds(this.o.toDip(screen.visibleFrame));
    }
    const v = this.visible;
    if (!v) return;
    const space = this.space(v);
    const figure = this.o.figure(), start = figure && pointerStart(figure, space.helperY, space.mainHeight);
    const placed = placeAnnotations(this.visibleMarks(), this.windows, start).placed;
    this.targets = placed.flatMap(a => {
      if (a.fading || !['box', 'sketch', 'pointer'].includes(a.kind)) return [];
      const r = a.rect;
      return [this.o.fromC3({ ...r, y: this.o.helperY(r.y, r.h, space.mainHeight) })];
    });
    if (!placed.some(a => a.text)) this.textBoxes = [];
    const annotations = placed.map((a) => pageAnnotation(a, space));
    this.states.send({ annotations, ...(this.style && { style: this.style }) });
  }
}

/** Her annotations from `/feed` and the windows they point at (`handleAnnotations`): none while she is hidden, and none kept
 *  past a `gap` or `reset`, after which agentd's list is not known; `clear` takes both down (she hides, agentd stops). */
export function annotationFeed(o: { hidden(): boolean; overlay(): AnnotationOverlayWindow | null; point(windowIds: number[]): void;
  log(line: string): void }): { receive(e: StreamEvent): void; clear(): void } {
  const clear = () => {
    o.overlay()?.stop();
    o.point([]);
  };
  return {
    receive: (e) => {
      if (e.event === 'gap' || e.event === 'reset') clear();
      else if (!o.hidden()) handleAnnotations(e, o.overlay(), o.point, o.log);
    },
    clear,
  };
}
