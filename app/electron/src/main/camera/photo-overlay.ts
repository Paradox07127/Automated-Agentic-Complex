// 拍照's window: `stack.html#/photo` in a transparent overlay over the visible frame of the screen under her foot, shown
// without taking the front app. Only the bar the page reports takes the pointer; Esc and a press outside it close it. While it
// is open her renderer holds the photo state (C3 `set_render.photo`). Only this page gets the `photo.*` ops.
// Frames are in the placement space (y up) unless named DIP or page.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure, type Handler } from '../../common/bridge.ts';
import type { Box } from '../../common/c3.ts';
import { placementToCss } from '../../common/desktop-layout.ts';
import { asObject } from '../../common/json.ts';
import type { PageSession } from '../../common/page.ts';
import { type ScreenInfo, screenUnderFoot } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { InteractiveOverlay, type OverlayOptions, type Region } from '../interactive-overlay.ts';
import type { AvatarHost } from '../ops/avatar.ts';
import { watch } from '../ops/events.ts';

/** Where the photo state and the shutter go. */
export type PhotoTarget = Pick<AvatarHost, 'hello' | 'companionCapabilities' | 'sendPhoto' | 'capture' | 'on'>;

export interface PhotoOverlayOptions extends OverlayOptions {
  /** `stack.html#/photo`. */
  url: string;
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none. */
  figure(): Box | null;
  link: PhotoTarget;
}

/** `photo.onState`: her figure in the page and whether both sides list C3 `photo` and `capture`. */
interface PhotoOverlayState { anchor: Region; photo: boolean; capture: boolean }

/** C3 `set_render.photo` ranges. */
const APERTURE = { min: 1.4, max: 32 }, FOCUS = { min: 0.1, max: 10 };
/** The game's camera on opening: f/32, focus on her. */
const OPEN_APERTURE = 32;

export class PhotoOverlayWindow extends InteractiveOverlay<PhotoOverlayOptions> {
  /** `photo.onState`: the last one replayed to a new page. */
  readonly states = new PushSource('state');
  private state: PhotoOverlayState | null = null;
  private unlink: (() => void) | null = null;

  get open(): boolean { return this.state !== null; }

  /** False when she has no figure to stand the bar under. */
  begin(): boolean {
    if (this.state) return true;
    const visual = this.o.figure();
    if (!visual) return false;
    const figure = this.o.fromC3(visual);
    const screen = screenUnderFoot(figure, this.o.screens());
    if (!screen) return false;
    const win = this.window();
    const v = this.visible = screen.visibleFrame;
    const k = this.scale(v);
    const fig = placementToCss(figure, k), vis = placementToCss(v, k);
    const listed = this.o.link.hello?.capabilities ?? [];
    const both = (c: string) => listed.includes(c) && this.o.link.companionCapabilities.includes(c);
    // Her figure in the top-left space of the visible frame (CSS px).
    this.state = { anchor: { x: fig.x - vis.x, y: vis.y + vis.h - (fig.y + fig.h), width: fig.w, height: fig.h },
      photo: both('photo'), capture: both('capture') };
    if (this.state.photo) this.o.link.sendPhoto?.(true, OPEN_APERTURE, null);
    this.states.send(this.state);
    this.unlink = this.o.link.on?.((e) => { if (e.kind === 'lost') this.end(); }) ?? null;
    this.show(win, v);
    return true;
  }

  protected ops(): Record<string, Handler<PageSession>> {
    const opened = () => {
      if (!this.state) throw new BridgeFailure('failed', i18n.t('appMain:photo.ended'));
    };
    return {
      'photo.onState': watch('photo.onState', this.states),
      'photo.set': ([s]) => {
        const o = asObject(s);
        const { aperture, focus } = o ?? {};
        if (typeof aperture !== 'number' || aperture < APERTURE.min || aperture > APERTURE.max
          || !(focus === 'auto' || (typeof focus === 'number' && focus >= FOCUS.min && focus <= FOCUS.max))) {
          throw new BridgeFailure('invalid_args', '{aperture 1.4–32, focus auto or 0.1–10}');
        }
        opened();
        // Whether it was sent does not reach the page.
        this.o.link.sendPhoto?.(true, aperture, typeof focus === 'number' ? focus : null);
        return null;
      },
      'photo.capture': async () => {
        opened();
        const link = this.o.link;
        if (!link.capture) throw new BridgeFailure('not_implemented', 'photo.capture');
        try {
          return { file: (await link.capture('transparent')).file };
        } catch (e) {
          throw new BridgeFailure('failed', e instanceof Error ? e.message : String(e));
        }
      },
      'photo.close': () => {
        this.end();
        return null;
      },
    };
  }

  protected key(name: string): boolean {
    if (name !== 'Escape') return false;
    this.end();
    return true;
  }

  protected cancel(): void {
    this.end();
  }

  /** Ends the photo state, once, and destroys the transient overlay window. */
  protected end(): void {
    const state = this.state;
    this.unlink?.();
    this.unlink = null;
    this.state = null;
    if (state?.photo) this.o.link.sendPhoto?.(false, OPEN_APERTURE, null);
    this.release();
  }
}
