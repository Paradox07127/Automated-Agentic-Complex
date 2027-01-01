// The preview in the main window: frames from the desktop renderer go to the page with Electron's `sharedTexture`, and the
// preload draws them (src/preload/index.ts). A window gets one connection for its life.
import type { PlayControl } from '../../../../../protocol/ui-bridge/motion.mts';
import { type BrowserWindow, screen, sharedTexture } from 'electron';
import { BridgeFailure } from '../../common/bridge.ts';
import { PREVIEW_CLEAR, PREVIEW_HIDE, PREVIEW_PLACE } from '../../common/channels.ts';
import { isObject, parseJson } from '../../common/json.ts';
import { PushSource } from '../../common/push.ts';
import type { AlertAddon } from '../message-box.ts';
import type { PreviewRect } from '../ops/preview.ts';
import { shellPlatform } from '../platform/index.ts';
import { type CameraView, previewOutput, PreviewSession, type PreviewSelection, type PreviewSurface, type PreviewTransport } from './session.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { slip } from '../log.ts';

/** The macOS addon (native/mac/preview.m): the Mach bootstrap name the renderer gets as
 *  `--agentic-complex-preview-rendezvous`, the same on every call, each line as its text, windows that must not activate
 *  the app, the blurred desktop under a page (`json`: a DesktopPanel blur, the holes in it and its shape), and message boxes. */
export interface MacAddon extends AlertAddon {
  rendezvous(): string;
  start(onMessage: (json: string, surface: PreviewSurface | null, sequence: number) => void): void;
  send(json: string): boolean;
  stop(): void;
  setPreventsActivation(nativeWindowHandle: Buffer, brushCanvas?: boolean): boolean;
  setBlur(nativeWindowHandle: Buffer, json: string): void;
}

/** The macOS addon as the preview's transport: each line parsed once, a line that is not a JSON object dropped. */
export function macTransport(addon: MacAddon): PreviewTransport<PreviewSurface> {
  return {
    start: (onMessage) => addon.start((json, surface, sequence) => {
      const message = parseJson(json);
      if (isObject(message)) onMessage(message, surface, sequence);
    }),
    send: (message) => addon.send(JSON.stringify(message)),
    stop: () => addon.stop(),
  };
}

interface WindowPreviewOptions {
  transport: PreviewTransport<PreviewSurface>;
  window(): BrowserWindow | null;
  log(line: string): void;
}

export class WindowPreview {
  private readonly options: WindowPreviewOptions;
  private win: BrowserWindow | null = null;
  private session: PreviewSession<PreviewSurface> | null = null;
  private shown = false;
  /** The preview was on screen as of the last sync, for its log line. */
  private onScreen = false;
  private rect: PreviewRect | null = null;
  /** The page's last view: one sent before the first show reaches the session that show attaches. */
  private lastView: CameraView | null = null;
  private volume = 1;
  private reload: (() => void) | null = null;
  readonly progress = new PushSource('progress');
  readonly position = new PushSource('position');

  constructor(options: WindowPreviewOptions) {
    this.options = options;
  }

  /** Shows the preview over `rect`, CSS px of the page's viewport; nothing without a window. */
  place(rect: PreviewRect): void {
    const win = this.options.window();
    if (!win || win.isDestroyed()) return;
    if (win !== this.win) this.attach(win);
    win.webContents.send(PREVIEW_PLACE);
    if (!this.shown) {
      const [w, h] = win.getContentSize();
      this.options.log(`character preview page show at ${rect.x},${rect.y} ${rect.w}x${rect.h} in content ${w}x${h}`);
    }
    this.shown = true;
    this.rect = rect;
    this.sync();
  }

  /** Plays `selection` at the output the placed rect takes in device pixels; true once it is drawn, false without a preview. */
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

  look(look: Record<string, unknown>): void { this.session?.look(look); }

  control(c: PlayControl): void { this.session?.control(c); }

  camera(id: string, on: boolean): void { this.session?.camera(id, on); }

  setVolume(gain: number): void {
    this.volume = gain;
    this.session?.setVolume(gain);
  }

  packagesChanged(): void { this.session?.packagesChanged(); }

  /** `f` is called when the view lost its service under a preview on screen. */
  onReload(f: () => void): void { this.reload = f; }

  hide(serviceEnding?: string): void {
    if (this.shown) this.options.log('character preview page hide');
    this.shown = false;
    if (serviceEnding) this.session?.disconnect(serviceEnding);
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
      transport: this.options.transport, log: this.options.log,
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
    session.setVolume(this.volume);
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
    const handle = shellPlatform() === 'mac' ? { ioSurface: surface.handle } : { ntHandle: surface.handle };
    try {
      imported = sharedTexture.importSharedTexture({
        textureInfo: { pixelFormat: 'bgra', codedSize: { width: surface.width, height: surface.height }, handle },
        allReferencesReleased: () => done(drawn),
      });
    } catch (e) {
      this.options.log(`character preview import failed: ${errorText(e)}`);
      slip(e);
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
