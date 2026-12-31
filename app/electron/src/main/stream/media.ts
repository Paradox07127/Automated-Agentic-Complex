// The sandboxed media page: its own non-persistent session, no page script, no main-window bridge.
import { BrowserWindow, desktopCapturer, screen, session } from 'electron';
import { MEDIA_CHANGED, MEDIA_REPLY, MEDIA_REQUEST, MEDIA_ROLE, PANEL_ROLE, type MediaMessage, type MediaReader, type MotionPicture, type MotionRequest, type Picture, type RenderRequest, type VideoPicture } from '../../common/capture.ts';
import { ORIGIN, SCHEME } from '../../common/ui.ts';
import { captureBounds, overlayOptions } from '../platform/index.ts';

export function cursorScreen() {
  return captureBounds(screen, screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds);
}

export async function displays() {
  const screens = screen.getAllDisplays();
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  return screens.map(d => {
    const source = sources.find(s => s.display_id === String(d.id));
    if (!source) throw new Error('capture_failed');
    return { id: source.id, bounds: captureBounds(screen, d.bounds), points: Math.max(d.bounds.width, d.bounds.height) };
  });
}

const registered = new Set<string>();

/** A window whose session reaches nothing but what `answer` gives for the app's own origin. */
export function isolated(preload: string, role: string, answer: (request: Request) => Response | Promise<Response>, size: { width: number; height: number }) {
  const partition = session.fromPartition('aac-' + role);
  if (registered.has(role)) partition.protocol.unhandle(SCHEME);
  registered.add(role);
  partition.protocol.handle(SCHEME, answer);
  const win = new BrowserWindow({ ...size, show: false, frame: false, movable: true, resizable: false, fullscreenable: false,
    minimizable: false, maximizable: false, skipTaskbar: true,
    ...(role === PANEL_ROLE && { type: overlayOptions().type, transparent: true, hasShadow: false, backgroundColor: '#00000000' }),
    webPreferences: { session: partition, additionalArguments: [role], preload,
      nodeIntegration: false, sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  return win;
}

const blank = (request: Request) => request.url !== ORIGIN + '/isolated' ? new Response(null, { status: 404 })
  : new Response('<!doctype html><title></title>', { headers: { 'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'" } });

export class ScreenReader implements MediaReader {
  private readonly preload: string;
  private win: BrowserWindow | null = null;
  private ready: Promise<void> | null = null;
  private next = 0;
  private pending = new Map<number, (picture: unknown, error?: string) => void>();
  changed: (() => void) | null = null;

  constructor(preload: string) { this.preload = preload; }

  async sources(ids: string[], fps: number, sharing: number | null, motion: string | null) {
    if (!this.win) {
      const win = this.win = isolated(this.preload, MEDIA_ROLE, blank, { width: 1, height: 1 });
      win.webContents.ipc.on(MEDIA_REPLY, (_e, n: number, result: unknown, error?: string) => {
        this.pending.get(n)?.(result, error);
      });
      win.webContents.ipc.on(MEDIA_CHANGED, () => this.changed?.());
      const lost = () => { if (this.win === win) this.dispose(); };
      win.webContents.once('render-process-gone', lost);
      win.once('closed', lost);
      this.ready = win.loadURL(ORIGIN + '/isolated');
    }
    const win = this.win;
    await this.ready;
    if (this.win !== win) throw new Error('stream_ended');
    await this.send({ ids, fps, sharing, motion });
  }

  read(request: RenderRequest) { return this.send<Picture | null>(request); }

  motion(request: MotionRequest) { return this.send<MotionPicture>(request); }

  async push(id: string, frame: VideoPicture | null) { await this.send({ push: id, frame }); }

  private send<T>(request: MediaMessage): Promise<T> {
    const win = this.win;
    if (!win || win.isDestroyed()) return Promise.reject(new Error('stream_ended'));
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      const timer = setTimeout(() => this.pending.get(id)?.(null, 'capture_failed'), 9000);
      this.pending.set(id, (picture, error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(new Error(error));
        else resolve(picture as T);
      });
      win.webContents.send(MEDIA_REQUEST, id, request);
    });
  }

  dispose() {
    const win = this.win;
    this.win = null;
    this.ready = null;
    for (const callback of this.pending.values()) callback(null, 'stream_ended');
    if (win && !win.isDestroyed()) win.destroy();
  }
}
