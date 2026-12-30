// The player's strip and, over it, the user's lists or the lyrics at the foot of the screen a dance plays on: `stack.html#/dance`, there while she dances on the
// desktop. The page shows the strip for the first seconds, once the pointer rests on its place or on her,
// and while she is paused. Its lists are open until a press elsewhere.
import type { DanceBarState } from '../../../../protocol/ui-bridge/desktop.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { BridgeFailure } from '../common/bridge.ts';
import type { Box } from '../common/c3.ts';
import type { Rect, ScreenInfo } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { finite, InteractiveOverlay, type OverlayOptions, within } from './interactive-overlay.ts';
import { watch } from './ops/events.ts';
import type { PageOps } from './ops/context.ts';
import { releaseKeyWindow } from './platform/index.ts';

/** The window, less wide on a narrow display and over all of the visible frame for lyrics that are an ASS file, which may stand anywhere, the strip's place in the middle of its foot, and its distance from the bottom of the visible
 *  frame, in DIP. */
const SIZE = { w: 1200, h: 520 };
const STRIP = { w: 530, h: 72 };
const FOOT = 12;
/** The pointer on its way across does not bring it up. */
const DWELL_MS = 300;
/** It stays this long once the pointer has left. */
const LINGER_MS = 2000;
/** The next dance of a list starts within it. */
const GAP_MS = 1500;

/** No `presses`: a press elsewhere leaves the strip and only closes its lists. */
interface DanceOverlayOptions extends Omit<OverlayOptions, 'presses'> {
  mouseDowns: NonNullable<OverlayOptions['presses']>;
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none. */
  figure(): Box | null;
  /** She is not hidden. */
  enabled(): boolean;
  /** The switch 舞蹈播放条. */
  bar(): boolean;
  /** The pointer is on her. */
  onHer(): boolean;
  volume(): number;
  setVolume(volume: number): void;
}

type Dance = Pick<DanceBarState, 'id' | 'title' | 'previous' | 'next' | 'lyrics'>;

export class DanceOverlayWindow extends InteractiveOverlay<DanceOverlayOptions> {
  private readonly states = new PushSource('state');
  /** What `plays` told last, also while nothing of it shows. */
  private dance: Dance | null = null;
  private state: DanceBarState | null = null;
  /** The visible frame of the display it is on. */
  private frame: Rect | null = null;
  /** Since when the pointer is on the strip or on her, or on neither. */
  private there: { on: boolean; at: number } = { on: false, at: -Infinity };
  private closing: ReturnType<typeof setTimeout> | null = null;
  /** The window's height in DIP, more than SIZE's while the lists are open. */
  private height = SIZE.h;
  /** Ends the watch for a press elsewhere, which runs while the lists are open. */
  private unwatch: (() => void) | null = null;
  /** The search field has the keyboard. */
  private typing = false;

  get open(): boolean { return this.state !== null; }
  /** The user's typing stays with the app in front, but for the search field's. */
  protected override get keyed(): boolean { return false; }
  /** The volume's thumb is let go over the bar's window even where the pointer has left it. */
  protected override get dragging(): boolean { return this.pressing; }

  /** The dance that plays now, or begins at `startsAt`, and the ones beside it in the list; null once none does. */
  plays(dance: Dance | null, startsAt: number | null = null): void {
    this.dance = dance;
    if (this.closing) clearTimeout(this.closing);
    this.closing = null;
    if (dance === null) {
      // Stopped while it was counted in.
      if (this.state?.startsAt != null) this.end();
      else if (this.state) this.closing = setTimeout(() => this.end(), GAP_MS);
      return;
    }
    if (!this.o.enabled() || (!this.o.bar() && dance.lyrics === null && startsAt === null)) return this.end();
    this.frame = this.underFoot(this.o.figure(), this.o.screens())?.visibleFrame ?? this.frame;
    if (!this.frame) return;
    if (this.state) {
      this.place(dance);
      return this.push({ ...dance, startsAt });
    }
    const win = this.window(), place = this.place(dance);
    win.on('blur', () => {
      this.typing = false;
      if (!win.isDestroyed()) win.setFocusable(false);
    });
    this.push({ ...dance, startsAt, near: false });
    this.show(win, place);
  }

  private place({ lyrics }: Pick<DanceBarState, 'lyrics'>): Rect {
    const v = this.frame!, k = this.scale(v), whole = lyrics !== null && 'script' in lyrics;
    const room = v.h - FOOT * k, w = whole ? v.w : Math.min(SIZE.w * k, v.w), h = whole ? room : Math.min(this.height * k, room);
    this.visible = { x: v.x + (v.w - w) / 2, y: v.y + FOOT * k, w, h };
    if (this.state) this.win?.setBounds(this.o.toDip(this.visible));
    return this.visible;
  }

  /** The lists have room from `height` on; without it they close. */
  private setLists(height: number | null): void {
    const open = height !== null;
    if (this.state === null || open === (this.unwatch !== null)) return;
    this.closeLists();
    if (open) {
      this.height = height;
      this.unwatch = this.o.mouseDowns((at) => {
        const p = this.toPage(this.o.fromC3({ x: at.x, y: at.y, w: 0, h: 0 }));
        if (!p || !this.regions.some((r) => within(r, p.x, p.y))) this.setLists(null);
      });
    }
    this.place(this.state);
    this.push({ open });
  }

  private closeLists(): void {
    this.unwatch?.();
    this.unwatch = null;
    this.height = SIZE.h;
    const typing = this.typing;
    this.typing = false;
    if (!typing || !this.win) return;
    releaseKeyWindow(this.win);
    this.win.setFocusable(false);
  }

  /** The displays changed: it stands on hers as they are now. */
  screensChanged(): void { if (this.state && this.dance) this.plays(this.dance, this.state.startsAt); }

  /** 舞蹈播放条 or the volume, whoever changed it. */
  settingChanged(): void {
    if (this.state?.lyrics === null && this.state.startsAt === null && !this.o.bar()) this.end();
    else if (this.state === null && this.dance !== null) this.plays(this.dance);
    else {
      if (!this.o.bar()) this.setLists(null);
      this.push({});
    }
  }

  private push(change: Partial<DanceBarState>): void {
    if (this.state === null && change.id === undefined) return;
    this.state = { ...this.state!, ...change, bar: this.o.bar(), volume: this.o.volume() };
    this.states.send(this.state);
  }

  override tick(): void {
    super.tick();
    const win = this.win;
    if (!this.state?.bar || !win || win.isDestroyed()) return;
    const m = this.o.cursor(), b = win.getBounds(), now = performance.now();
    const on = within({ x: b.x + (b.width - STRIP.w) / 2, y: b.y + b.height - STRIP.h, width: STRIP.w, height: STRIP.h }, m.x, m.y)
      || this.regions.some((r) => within(r, m.x - b.x, m.y - b.y)) || this.o.onHer();
    if (on !== this.there.on) this.there = { on, at: now };
    if (on !== this.state.near && now - this.there.at >= (on ? DWELL_MS : LINGER_MS)) this.push({ near: on });
  }

  protected ops(): PageOps {
    return {
      'dance.onState': watch('dance.onState', this.states),
      'dance.setVolume': ([volume]) => {
        if (typeof volume !== 'number' || !Number.isFinite(volume)) throw new BridgeFailure('invalid_args', 'volume 0–1');
        this.o.setVolume(clamp(volume, 0, 1));
        return null;
      },
      // The strip's own, or more for the lists over it.
      'window.setContentSize': ([size]) => {
        const { height, failed } = (size ?? {}) as Record<string, unknown>;
        if (!finite(height)) throw new BridgeFailure('invalid_args', '{width, height}');
        if (failed !== true) this.setLists((height as number) > STRIP.h ? height as number : null);
        return null;
      },
      'window.takeKey': () => {
        if (!this.unwatch || !this.win) return null;
        this.typing = true;
        this.win.setFocusable(true);
        this.win.focus();
        return null;
      },
    };
  }

  protected cancel(): void { this.end(); }

  protected end(): void {
    if (this.closing) clearTimeout(this.closing);
    this.closing = null;
    this.closeLists();
    this.state = null;
    this.there = { on: false, at: -Infinity };
    this.release();
  }
}
