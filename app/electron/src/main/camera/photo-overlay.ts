// 拍照's window: `stack.html#/photo` in a transparent overlay over the visible frame of the screen under her foot, shown
// without taking the front app. Only the bar the page reports takes the pointer; Esc and a press outside it close it.
// Only this page gets the `photo.*` ops. Frames are in the placement space (y up) unless named DIP or page.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure, type Handler } from '../../common/bridge.ts';
import type { Box } from '../../common/c3.ts';
import { placementToCss } from '../../common/desktop-layout.ts';
import type { PageSession } from '../../common/page.ts';
import { type ScreenInfo, screenUnderFoot } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { InteractiveOverlay, type OverlayOptions, type Region } from '../interactive-overlay.ts';
import type { AvatarHost } from '../ops/avatar.ts';
import { watch } from '../ops/events.ts';
import { errorText } from '../../common/error-text.ts';

/** Where the shutter goes. */
export type PhotoTarget = Pick<AvatarHost, 'hello' | 'companionCapabilities' | 'capture' | 'on'>;

export interface PhotoOverlayOptions extends OverlayOptions {
  /** `stack.html#/photo`. */
  url: string;
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none. */
  figure(): Box | null;
  link: PhotoTarget;
  /** 拷贝: the capture `file`, a name in the capture folder, onto the clipboard as an image; false when it does not read. */
  copyCapture(file: string): Promise<boolean>;
  /** The capture `file` in the file manager. */
  revealCapture(file: string): void;
}

/** `photo.onState`: her figure in the page and whether both sides list C3 `capture`. */
interface PhotoOverlayState { anchor: Region; capture: boolean }

export class PhotoOverlayWindow extends InteractiveOverlay<PhotoOverlayOptions> {
  /** `photo.onState`: the last one replayed to a new page. */
  readonly states = new PushSource('state');
  private state: PhotoOverlayState | null = null;
  /** This opening's last capture. */
  private shot: string | null = null;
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
    // Her figure in the top-left space of the visible frame (CSS px).
    this.state = { anchor: { x: fig.x - vis.x, y: vis.y + vis.h - (fig.y + fig.h), width: fig.w, height: fig.h },
      capture: listed.includes('capture') && this.o.link.companionCapabilities.includes('capture') };
    this.shot = null;
    this.states.send(this.state);
    this.unlink = this.o.link.on?.((e) => { if (e.kind === 'lost') this.end(); }) ?? null;
    this.show(win, v);
    return true;
  }

  protected ops(): Record<string, Handler<PageSession>> {
    const opened = () => {
      if (!this.state) throw new BridgeFailure('failed', i18n.t('appMain:photo.ended'));
    };
    const shot = (): string => {
      opened();
      if (this.shot === null) throw new BridgeFailure('failed', i18n.t('appMain:photo.noShot'));
      return this.shot;
    };
    return {
      'photo.onState': watch('photo.onState', this.states),
      'photo.capture': async () => {
        opened();
        const link = this.o.link;
        if (!link.capture) throw new BridgeFailure('not_implemented', 'photo.capture');
        try {
          const { file } = await link.capture('transparent');
          if (this.state) this.shot = file;
          return { file };
        } catch (e) {
          throw new BridgeFailure('failed', errorText(e));
        }
      },
      'photo.copy': async () => {
        if (!await this.o.copyCapture(shot())) throw new BridgeFailure('failed', i18n.t('appMain:photo.readFailed'));
        return null;
      },
      'photo.reveal': () => {
        this.o.revealCapture(shot());
        return null;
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

  /** Destroys the transient overlay window. */
  protected end(): void {
    this.unlink?.();
    this.unlink = null;
    this.state = null;
    this.shot = null;
    this.release();
  }
}
