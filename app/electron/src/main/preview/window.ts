// The preview in the main window: frames from the desktop renderer's preview go to the page with Electron's `sharedTexture`, and the preload
// draws them into a canvas in the page's preview layer, or over the rect the page reported without one (src/preload/index.ts). A window gets one connection for its life;
// closing it ends the connection.
import { type BrowserWindow, screen, sharedTexture } from 'electron';
import { BridgeFailure } from '../../common/bridge.ts';
import { PREVIEW_CLEAR, PREVIEW_HIDE, PREVIEW_PLACE } from '../../common/channels.ts';
import { isObject } from '../../common/json.ts';
import { PushSource } from '../../common/push.ts';
import type { PreviewRect } from '../ops/preview.ts';
import { sharedTextureHandle } from '../platform/index.ts';
import type { PreviewView } from './controller.ts';
import { type CameraView, previewOutput, PreviewSession, type PreviewSelection, type PreviewSurface, type PreviewTransport,
  type StageControl } from './session.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** The preview's transport to the renderer: the macOS addon itself, or the Windows addon under PipeTransport (pipe.ts). */
export interface PreviewAddon extends PreviewTransport<PreviewSurface> {
  /** The name the renderer gets as `--agentic-complex-preview-rendezvous`, the same on every call; null when this process has
   *  none, and no preview then. */
  rendezvous(): string | null;
}

/** The macOS addon (native/mac/preview.m): the Mach bootstrap name, each line as its text, and windows that must not activate
 *  the app. */
export interface MacAddon {
  rendezvous(): string;
  start(service: string, onMessage: (json: string, surface: PreviewSurface | null, sequence: number) => void): void;
  send(json: string): boolean;
  stop(): void;
  setPreventsActivation(nativeWindowHandle: Buffer, brushCanvas?: boolean): boolean;
}

/** The macOS addon as the preview's transport: each line parsed once, a line that is not a JSON object dropped. */
export function macTransport(addon: MacAddon): PreviewAddon {
  return {
    rendezvous: () => addon.rendezvous(),
    start: (service, onMessage) => addon.start(service, (json, surface, sequence) => {
      let message: unknown;
      try {
        message = JSON.parse(json);
      } catch {
        return;
      }
      if (isObject(message)) onMessage(message, surface, sequence);
    }),
    send: (json) => addon.send(json),
    stop: () => addon.stop(),
  };
}

interface WindowPreviewOptions {
  addon: PreviewTransport<PreviewSurface>;
  /** The addon's rendezvous. */
  service: string;
  /** Which handle a surface holds: an IOSurfaceRef on macOS, an NT handle on Windows. */
  platform: ShellPlatform;
  /** The main window, null when it is not open. */
  window(): BrowserWindow | null;
  log(line: string): void;
}

export class WindowPreview implements PreviewView {
  private readonly options: WindowPreviewOptions;
  private readonly service: string;
  private win: BrowserWindow | null = null;
  private session: PreviewSession<PreviewSurface> | null = null;
  private shown = false;
  /** The preview was on screen as of the last sync, for its log line. */
  private onScreen = false;
  private rect: PreviewRect | null = null;
  /** The page's last view: one sent before the first show reaches the session that show attaches. */
  private lastView: CameraView | null = null;
  private reload: (() => void) | null = null;
  readonly progress = new PushSource('progress');
  readonly position = new PushSource('position');

  constructor(options: WindowPreviewOptions) {
    this.options = options;
    this.service = options.service;
  }

  place(rect: PreviewRect): void {
    const win = this.options.window();
    if (!win || win.isDestroyed()) return;
    if (win !== this.win) this.attach(win);
    win.webContents.send(PREVIEW_PLACE, rect);
    if (!this.shown) {
      const [w, h] = win.getContentSize();
      this.options.log(`character preview page show at ${rect.x},${rect.y} ${rect.w}x${rect.h} in content ${w}x${h}`);
    }
    this.shown = true;
    this.rect = rect;
    this.sync();
  }

  /** Plays `selection` at the output the placed rect takes in device pixels, as the preload sizes its canvas. */
  async load(selection: PreviewSelection): Promise<boolean> {
    if (!this.session) return false;
    // A session lives while its window does.
    const win = this.win!;
    const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor * win.webContents.getZoomFactor();
    const output = this.rect && previewOutput(this.rect, scale);
    await this.session.load(output ? { ...selection, output } : selection);
    return true;
  }

  sequence(clips: string[], blendSeconds: number[]): Promise<void> {
    if (!this.session) return Promise.reject(new BridgeFailure('unavailable', 'no live preview'));
    return this.session.sequence(clips, blendSeconds);
  }

  view(v: CameraView): void {
    this.lastView = v;
    this.session?.view(v);
  }

  control(c: StageControl): void {
    this.session?.control(c);
  }

  onReload(f: () => void): void {
    this.reload = f;
  }

  hide(): void {
    if (this.shown) this.options.log('character preview page hide');
    this.shown = false;
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(PREVIEW_HIDE);
    this.sync();
  }

  /** Why the preview is not on screen in `win`; null while it is. */
  private offScreen(win: BrowserWindow): string | null {
    if (!this.shown) return 'not placed';
    if (win.isDestroyed()) return 'window closed';
    if (!win.isVisible()) return 'window not visible';
    return win.isMinimized() ? 'window minimized' : null;
  }

  /** Logs a change of on screen, then has the session pause or resume to match. */
  private sync(): void {
    const win = this.win;
    if (!win || !this.session) return;
    const off = this.offScreen(win);
    if ((off === null) !== this.onScreen) {
      this.onScreen = off === null;
      this.options.log(`character preview ${off === null ? 'on screen' : `off screen: ${off}`}`);
    }
    this.session.syncPlayback();
  }

  private attach(win: BrowserWindow): void {
    this.session?.disconnect();
    this.win = win;
    this.shown = false;
    this.onScreen = false;
    const active = () => this.offScreen(win) === null;
    const session = this.session = new PreviewSession<PreviewSurface>({
      transport: this.options.addon, service: this.service, log: this.options.log,
      presenter: {
        get active() { return active(); },
        clear: () => { if (!win.isDestroyed()) win.webContents.send(PREVIEW_CLEAR); },
        present: (surface, done) => this.present(win, surface, done),
      },
      reload: () => this.reload?.(),
      progress: (fraction) => this.progress.send(fraction === null ? null : { fraction }),
      position: (p) => this.position.send(p),
    });
    if (this.lastView) session.view(this.lastView);
    const sync = () => {
      if (this.session === session) this.sync();
    };
    for (const event of ['show', 'hide', 'minimize', 'restore'] as const) win.on(event as 'show', sync);
    // A new document has no canvas until its page places the preview again.
    win.webContents.on('did-start-navigation', (e) => {
      if (!e.isMainFrame || e.isSameDocument || this.win !== win) return;
      this.shown = false;
      sync();
    });
    win.on('closed', () => {
      session.disconnect();
      if (this.win !== win) return;
      this.win = null;
      this.session = null;
    });
  }

  /** Imports the frame's surface and hands it to the page; `done` once the page and this process have released it. */
  private async present(win: BrowserWindow, surface: PreviewSurface, done: (drawn: boolean) => void): Promise<void> {
    let drawn = false;
    let imported: Electron.SharedTextureImported;
    // Electron holds the IOSurface itself, or duplicates the NT handle, when it imports a shared texture.
    const handle = sharedTextureHandle(surface.handle, this.options.platform);
    try {
      imported = sharedTexture.importSharedTexture({
        textureInfo: { pixelFormat: 'bgra', codedSize: { width: surface.width, height: surface.height }, handle },
        allReferencesReleased: () => {
          done(drawn);
        },
      });
    } catch (e) {
      this.options.log(`character preview import failed: ${errorText(e)}`);
      return done(false);
    }
    try {
      await sharedTexture.sendSharedTexture({ frame: win.webContents.mainFrame, importedSharedTexture: imported });
      drawn = true;
    } catch {
      // The frame did not reach the page, but its import still needs to be released.
    } finally {
      imported.release();
    }
  }
}
