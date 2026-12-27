// The player's strip at the foot of the screen a dance plays on: `stack.html#/dance` in a window no larger than the strip, there while
// she dances on the desktop. The page shows it for the first seconds, while the pointer rests there and while she is paused.
import type { DanceBarState } from '../../../../protocol/ui-bridge/desktop.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { BridgeFailure } from '../common/bridge.ts';
import type { Box } from '../common/c3.ts';
import type { Rect, ScreenInfo } from '../common/placement.ts';
import { PushSource } from '../common/push.ts';
import { InteractiveOverlay, type OverlayOptions, within } from './interactive-overlay.ts';
import { watch } from './ops/events.ts';
import type { PageOps } from './ops/context.ts';

/** The window, and its distance from the bottom of the visible frame, in DIP. */
const SIZE = { w: 620, h: 72 };
const FOOT = 12;
/** The pointer on its way across the strip does not bring it up. */
const DWELL_MS = 250;
/** The next dance of a list starts within it. */
const GAP_MS = 1500;

/** No `presses`: a press elsewhere leaves it. */
interface DanceOverlayOptions extends Omit<OverlayOptions, 'presses'> {
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none. */
  figure(): Box | null;
  /** The switch 舞蹈播放条, and she is not hidden. */
  enabled(): boolean;
  volume(): number;
  setVolume(volume: number): void;
}

export class DanceOverlayWindow extends InteractiveOverlay<DanceOverlayOptions> {
  private readonly states = new PushSource('state');
  private state: DanceBarState | null = null;
  private arrived: number | null = null;
  private closing: ReturnType<typeof setTimeout> | null = null;

  get open(): boolean { return this.state !== null; }
  /** The user's typing stays with the app in front. */
  protected override get keyed(): boolean { return false; }

  /** The dance that plays now and the ones beside it in the list; null once none does. */
  plays(dance: Pick<DanceBarState, 'id' | 'title' | 'previous' | 'next'> | null): void {
    if (this.closing) clearTimeout(this.closing);
    this.closing = null;
    if (dance === null) {
      if (this.state) this.closing = setTimeout(() => this.end(), GAP_MS);
      return;
    }
    if (!this.o.enabled()) return this.end();
    if (this.state) return this.push(dance);
    const screen = this.underFoot(this.o.figure(), this.o.screens());
    if (!screen) return;
    const win = this.window(), v = screen.visibleFrame, k = this.scale(v);
    const strip: Rect = this.visible = { x: v.x + (v.w - SIZE.w * k) / 2, y: v.y + FOOT * k, w: SIZE.w * k, h: SIZE.h * k };
    this.push({ ...dance, near: false });
    this.show(win, strip);
  }

  /** Of the setting, whoever changed it. */
  volumeChanged(): void { this.push({}); }

  private push(change: Partial<DanceBarState>): void {
    if (this.state === null && change.id === undefined) return;
    this.state = { ...this.state!, ...change, volume: this.o.volume() };
    this.states.send(this.state);
  }

  override tick(): void {
    super.tick();
    const win = this.win;
    if (!this.state || !win || win.isDestroyed()) return;
    const m = this.o.cursor();
    if (!within(win.getBounds(), m.x, m.y)) this.arrived = null;
    else this.arrived ??= performance.now();
    const near = this.arrived !== null && performance.now() - this.arrived >= DWELL_MS;
    if (near !== this.state.near) this.push({ near });
  }

  protected ops(): PageOps {
    return {
      'dance.onState': watch('dance.onState', this.states),
      'dance.setVolume': ([volume]) => {
        if (typeof volume !== 'number' || !Number.isFinite(volume)) throw new BridgeFailure('invalid_args', 'volume 0–1');
        this.o.setVolume(clamp(volume, 0, 1));
        return null;
      },
    };
  }

  protected cancel(): void { this.end(); }

  protected end(): void {
    if (this.closing) clearTimeout(this.closing);
    this.closing = null;
    this.state = null;
    this.arrived = null;
    this.release();
  }
}
