// Her annotations' window, over the display of her first annotation, there while she has annotations up and between the steps
// of an action. A press inside a box still reaches the app under it and is told to agentd. Frames are in the placement
// space (y up) unless named page.
import { BridgeFailure } from '../common/bridge.ts';
import type { HelperY } from '../common/attention.ts';
import {
  type Annotation, boxAt, coveredShare, globalToPage, pageAnnotation, type PageSpace, placeAnnotations, pointerStart, textOnly,
} from '../common/annotations.ts';
import type { Box } from '../common/c3.ts';
import { sameBounds } from '../common/capture.ts';
import type { StreamEvent } from '../common/page.ts';
import type { Rectangle } from 'electron';
import { type Point, type Rect, type ScreenInfo, screenFor } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { type RawWindow, readWindows } from '../common/surfaces.ts';
import type { HelperAnswer, HelperPort } from '../common/push-to-talk.ts';
import { InteractiveOverlay, type OverlayOptions, type Region, within } from './interactive-overlay.ts';
import { watch } from './ops/events.ts';
import { placementScale } from './platform/screens.ts';
import { sourceWindowId } from './stream/frames.ts';
import { handleAnnotations } from './wiring.ts';
import type { AnnotationStyle } from '../../../../protocol/ui-bridge/annotations.mts';
import type { PageOps } from './ops/context.ts';

export type GoneReason = 'user' | 'window_gone' | 'overlay_lost';

interface AnnotationOverlayOptions extends OverlayOptions {
  /** Match new inline text to a shared surface once, never on the window poll. */
  matchPage?(list: Annotation[], previous: Annotation[]): Annotation[];
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none. It picks the screen and starts a pointer without `from`. */
  figure(): Box | null;
  helper: HelperPort;
  helperY: HelperY;
  mainHeight(): number;
  /** An annotation the user closed, whose window went or whose page was lost, already off the list. */
  onGone(id: string, reason: GoneReason): void;
  /** The user's mouse presses (the helper's `input.watch`), at the pointer in C3 global points, until the returned
   *  function is called. */
  mouseDowns(listener: (at: Point) => void): () => void;
  onPressed(id: string): void;
  /** This app's processes: their windows cover no mark. */
  ownPids(): readonly number[];
  /** The controls her step is on now, in DIP; none once it is over. */
  acting(targets: Rectangle[]): void;
}

const WINDOW_POLL_MS = 250;
/** Half a mark no longer says what it points at. It comes back with most of its place free, so a window's edge that wavers
 *  across it does not make it flicker. */
const HIDE_SHARE = 0.5, SHOW_SHARE = 0.25;

/** It is about what the window shows there: a scroll takes that away. A mark of her step ends with the step. */
const onContent = (a: Annotation) => a.window_id !== undefined && !a.act;

export class AnnotationOverlayWindow extends InteractiveOverlay<AnnotationOverlayOptions> {
  /** `annotate.onState`: the annotations in the page; the last one replayed to a new page. */
  readonly states = new PushSource('state');
  private list: Annotation[] = [];
  private hadText = false;
  /** She is acting: the window stays between two steps' marks. */
  private needed = false;
  private style: AnnotationStyle | null = null;
  private windows: RawWindow[] | null = null;
  private poll?: ReturnType<typeof setInterval>;
  private polling = false;
  /** Bumped by each `set`: a `windows.list` asked for before it is not applied. */
  private generation = 0;
  private bounds: Region | null = null;
  /** Ends the press listening, while the window is up. */
  private unlisten: (() => void) | null = null;

  /** The marks not drawn because a window in front covers their place. */
  private covered = new Set<string>();
  /** The marks taken down here, which a list that agentd sent before it heard of it still has. */
  private removed = new Set<string>();
  /** Where the page last drew each mark's text, from the corner of the mark's rect: it measures none of a hidden mark. */
  private readonly texts = new Map<string, Rect>();
  /** `input.watch` is on for the user's scrolls. */
  private hearing = false;
  private textBoxes: Rect[] = [];
  private targets: Rect[] = [];

  /** Measured text, including inline reflow, and current targets in placement coordinates.
   * A flight path, press ring or fading stroke never makes the character walk. */
  occupied(): Rect[] { return this.open ? [...this.textBoxes, ...this.targets] : []; }

  protected cards(rects: (Rect & { id?: string })[]) {
    const v = this.visible;
    if (!v) return;
    const scale = this.scale(v);
    const placed = placeAnnotations(this.list, this.windows).placed;
    this.textBoxes = rects.flatMap(r => {
      const l = Math.max(0, r.x * scale), t = Math.max(0, r.y * scale);
      const right = Math.min(v.w, (r.x + r.w) * scale), bottom = Math.min(v.h, (r.y + r.h) * scale);
      if (right <= l || bottom <= t) return [];
      const box = { x: v.x + l, y: v.y + v.h - bottom, w: right - l, h: bottom - t };
      const mark = placed.find(a => a.id === r.id), at = mark && this.placement(mark.rect);
      if (at) this.texts.set(mark.id, { ...box, x: box.x - at.x, y: box.y - at.y });
      return [box];
    });
  }

  get open(): boolean { return this.list.length > 0; }

  /** Only a canvas that has never displayed text can be treated as transparent.
   * The compositor may still hold an earlier label after the list changes. */
  get drawingWindow(): number | null {
    if (!this.visible || this.hadText || !this.win || this.win.isDestroyed()) return null;
    return sourceWindowId(this.win.getMediaSourceId()) || null;
  }

  /** Load the transparent page while a visual action is being planned. Until a mark actually
   *  arrives it stays hidden, with no window polling, pointer timer or input subscription. */
  prepareAction(needed: boolean): void {
    this.needed = needed;
    if (this.open) return;
    if (needed) this.window();
    else if (this.win) this.end();
  }

  set(list: Annotation[], style: AnnotationStyle | null = null): void {
    this.removed = new Set(list.map((a) => a.id).filter((id) => this.removed.has(id)));
    const left = list.filter((a) => !this.removed.has(a.id));
    this.list = this.o.matchPage?.(left, this.list) ?? left;
    this.hadText ||= list.some(a => a.text !== undefined);
    this.style = style;
    this.generation += 1;
    if (!this.open) {
      this.emptied();
      return;
    }
    if (!this.visible) {
      const screen = this.screen();
      if (!screen) return;
      const win = this.window();
      this.push(screen);
      this.show(win, screen.visibleFrame);
      this.unlisten = this.o.mouseDowns((at) => this.pressedAt(at));
    } else {
      this.push();
    }
    this.syncPoll();
  }

  protected ops(): PageOps {
    return {
      'annotate.onState': watch('annotate.onState', this.states),
      'annotate.dismiss': ([id]) => {
        if (typeof id !== 'string') throw new BridgeFailure('invalid_args', 'id: string');
        this.remove([id], 'user');
        return null;
      },
    };
  }

  protected cancel(): void {
    const lost = this.list;
    this.end();
    for (const a of lost) this.o.onGone(a.id, 'overlay_lost');
  }

  /** The last mark went. A window that showed text goes with it, or her pictures would leave it out as private. */
  private emptied(): void {
    this.o.acting([]);
    if (!this.needed || !this.visible || this.hadText) return this.end();
    this.states.send({ annotations: [] });
    this.regions = [];
    this.targets = [];
    this.textBoxes = [];
    this.windows = null;
    this.syncPoll();
    this.tick();
  }

  protected end(): void {
    this.list = [];
    this.o.acting([]);
    this.states.send({ annotations: [] });
    this.style = null;
    this.visible = null;
    this.regions = [];
    this.hadText = false;
    this.targets = [];
    this.textBoxes = [];
    this.windows = null;
    this.bounds = null;
    clearInterval(this.poll);
    this.poll = undefined;
    this.hear(false);
    this.covered.clear();
    this.texts.clear();
    this.unlisten?.();
    this.unlisten = null;
    this.release();
  }

  /** A press at C3 point `at`: the box under it, if any, is told unless the press is on a close button; the press itself is
   *  the app's. */
  private pressedAt(at: Point): void {
    const p = { x: at.x, y: this.o.helperY(at.y, 0, this.o.mainHeight()) }, v = this.visible;
    const page = v && globalToPage({ ...p, w: 0, h: 0 }, this.space(v));
    if (page && this.regions.some((r) => within(r, page.x, page.y))) return;
    const box = boxAt(placeAnnotations(this.list, this.windows).placed.filter((a) => !this.covered.has(a.id)), p);
    const own = this.o.ownPids(), front = this.windows?.find((w) => this.covers(w, own) && within({ ...w.bounds, width: w.bounds.w, height: w.bounds.h }, p.x, p.y));
    if (box && (box.window_id === undefined || !front || front.id === box.window_id)) this.o.onPressed(box.id);
  }

  private async readWindows(): Promise<void> {
    const helper = this.o.helper;
    if (this.polling) return;
    this.polling = true;
    const generation = this.generation;
    let reply: HelperAnswer<'windows.list'>;
    try {
      reply = await helper.request('windows.list', { layer0_only: true, include_titles: false });
    } finally {
      this.polling = false;
    }
    if (!reply.ok || !this.poll) return;
    // A list set meanwhile may hang on a window this answer does not know yet.
    if (generation !== this.generation) return this.readWindows();
    this.windows = readWindows(reply.result);
    const { gone } = placeAnnotations(this.list, this.windows);
    if (gone.length > 0) this.remove(gone, 'window_gone');
    else this.push();
  }

  /** The helper's `input.activity`: the user scrolled the window `window_id`. */
  event(name: string, data: Record<string, unknown>): void {
    if (name !== 'input.activity' || data.kind !== 'scroll' || data.own === true || !this.hearing) return;
    if (typeof data.window_id === 'number') this.scrolled(data.window_id);
  }

  /** The user or she scrolled that window. */
  scrolled(windowId: number): void {
    this.remove(this.list.filter((a) => onContent(a) && a.window_id === windowId).map((a) => a.id), 'window_gone');
  }

  private covers(w: RawWindow, own: readonly number[]): boolean { return w.layer === 0 && w.alpha > 0 && !own.includes(w.pid); }

  /** `placed` without the marks under the windows in front of theirs. A mark of her step stays: she acts on what is in front. */
  private uncovered(placed: Annotation[]): Annotation[] {
    const windows = this.windows ?? [], own = this.o.ownPids(), was = this.covered;
    const shown = placed.filter((a) => {
      const at = windows.findIndex((w) => w.id === a.window_id);
      if (a.act || at < 1) return true;
      const over = windows.slice(0, at).filter((w) => this.covers(w, own)).map((w) => this.placement(w.bounds));
      const rect = this.placement(a.rect), text = this.texts.get(a.id);
      const parts = [...(text && textOnly(a) ? [] : [rect]), ...(text ? [{ ...text, x: rect.x + text.x, y: rect.y + text.y }] : [])];
      const share = Math.max(...parts.map((r) => coveredShare(r, over)));
      return was.has(a.id) ? share <= SHOW_SHARE : share < HIDE_SHARE;
    });
    this.covered = new Set(placed.filter((a) => !shown.includes(a)).map((a) => a.id));
    return shown;
  }

  private remove(ids: string[], reason: GoneReason): void {
    const removed = this.list.filter((a) => ids.includes(a.id));
    if (removed.length === 0) return;
    this.list = this.list.filter((a) => !ids.includes(a.id));
    for (const a of removed) this.removed.add(a.id);
    if (this.open) {
      this.push();
      this.syncPoll();
    } else this.emptied();
    for (const a of removed) this.o.onGone(a.id, reason);
  }

  private syncPoll(): void {
    for (const id of this.texts.keys()) if (!this.list.some((a) => a.id === id)) this.texts.delete(id);
    const onWindows = this.list.some((a) => a.window_id !== undefined);
    if (onWindows && !this.poll) {
      this.poll = setInterval(() => void this.readWindows(), WINDOW_POLL_MS);
      void this.readWindows();
    } else if (!onWindows) {
      clearInterval(this.poll);
      this.poll = undefined;
    }
    this.hear(this.list.some(onContent));
  }

  private hear(on: boolean): void {
    if (on === this.hearing) return;
    this.hearing = on;
    void this.o.helper.request('input.watch', { enabled: on }, undefined, 'annotate');
  }

  /** The display of the first annotation placed, else the one under her foot. */
  private screen(): ScreenInfo | undefined {
    const screens = this.o.screens(), first = placeAnnotations(this.list, this.windows).placed[0];
    const on = first && screenFor(this.placement(first.rect), screens);
    if (on) return on;
    return this.underFoot(this.o.figure(), screens);
  }

  /** A global rect (top-left origin) in the placement space. */
  private placement(r: Box): Rect { return this.o.fromC3({ ...r, y: this.o.helperY(r.y, r.h, this.o.mainHeight()) }); }

  private space(visible: Rect): PageSpace {
    return { helperY: this.o.helperY, mainHeight: this.o.mainHeight(), fromC3: this.o.fromC3, visible, scale: placementScale(visible, () => this.bounds!) };
  }

  /** The placed annotations in the top-left space of the visible frame (CSS px), the window moved first to the display
   *  they are on. */
  private push(screen = this.screen()): void {
    if (!this.win || !screen) return;
    const v = this.visible = screen.visibleFrame, bounds = this.o.toDip(v);
    if (this.bounds && !sameBounds(this.bounds, bounds)) {
      this.regions = [];
      this.win.setBounds(bounds);
    }
    this.bounds = bounds;
    const space = this.space(v);
    const figure = this.o.figure(), start = figure && pointerStart(figure, space.helperY, space.mainHeight);
    const placed = placeAnnotations(this.list, this.windows, start).placed, shown = this.uncovered(placed);
    this.targets = shown.filter(a => !a.fading && ['box', 'sketch', 'pointer'].includes(a.kind)).map(a => this.placement(a.rect));
    if (!shown.some(a => a.text)) this.textBoxes = [];
    this.o.acting(placed.filter(a => a.act && !a.fading && ['box', 'pointer', 'arrow', 'ring', 'hold'].includes(a.kind))
      .flatMap(({ kind, rect, from }) => kind === 'arrow' && from ? [rect, { ...rect, x: from.x - rect.w / 2, y: from.y - rect.h / 2 }] : [rect])
      .map(rect => this.o.toDip(this.placement(rect))));
    this.states.send({ annotations: shown.map((a) => pageAnnotation(a, space)), ...(this.style && { style: this.style }) });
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
