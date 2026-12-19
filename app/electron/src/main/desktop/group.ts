// The bubble's, the chip's and the dock's windows: one page process for the three. With no window in the group the
// next is made directly; else a window of the group whose page is up opens it with `window.open`, which keeps the new
// page in its opener's process, and the new window outlives its opener.
import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents, WindowOpenHandlerResponse } from 'electron';
import type { PanelKind } from '../../common/desktop-layout.ts';
import type { Cancel } from '../../common/page.ts';

/** Gets a panel's window; `loading`, it already loads the URL asked for. */
export type TakeWindow = (win: BrowserWindow, loading: boolean) => void;

export interface GroupPorts {
  /** What a panel window is made with: a new object at each call, as two windows must not share one. */
  options(): BrowserWindowConstructorOptions;
  /** A panel window at `kind`'s overlay level. */
  make(kind: PanelKind, options: BrowserWindowConstructorOptions): BrowserWindow;
}

interface Request { kind: PanelKind; url: string; take: TakeWindow | null }

export class PanelGroup {
  private readonly ports: GroupPorts;
  private readonly windows = new Set<BrowserWindow>();
  /** The windows whose page is up, the opener first. */
  private readonly ready = new Set<BrowserWindow>();
  private readonly waiting: Request[] = [];
  /** The request whose window.open `by`'s page runs; `url` is what its open handler may allow, once. */
  private opening: { request: Request; by: WebContents; url: string | null } | null = null;

  constructor(ports: GroupPorts) {
    this.ports = ports;
  }

  /** `take` gets a window that loads `url`, now or once an opener's page is up; the returned function drops the request. */
  request(kind: PanelKind, url: string, take: TakeWindow): Cancel {
    const request: Request = { kind, url, take };
    this.waiting.push(request);
    this.next();
    return () => {
      request.take = null;
      const i = this.waiting.indexOf(request);
      if (i >= 0) this.waiting.splice(i, 1);
    };
  }

  /** `contents`' page opens `url`: the open handler's answer when it is the open the group waits for, else null. */
  opens(contents: WebContents, url: string): WindowOpenHandlerResponse | null {
    const o = this.opening;
    if (!o || o.by !== contents || o.url !== url) return null;
    o.url = null;
    return {
      action: 'allow', outlivesOpener: true, overrideBrowserWindowOptions: this.ports.options(),
      // `options.webContents` is the page Electron made in the opener's process: the window must be made on it.
      createWindow: (options) => {
        this.opening = null;
        const win = this.ports.make(o.request.kind, { ...options, ...this.ports.options() }), made = win.webContents;
        const take = o.request.take;
        // Its page's preload asks for its bridge as it starts: `take` registers the page before this returns.
        if (take) {
          this.join(win);
          take(win, true);
        } else {
          setImmediate(() => win.destroy());
        }
        this.next();
        return made;
      },
    };
  }

  private next(): void {
    const request = this.waiting[0];
    if (!request || this.opening) return;
    if (this.windows.size === 0) {
      this.waiting.shift();
      const win = this.ports.make(request.kind, this.ports.options());
      this.join(win);
      request.take!(win, false);
      return this.next();
    }
    const [opener] = this.ready;
    if (!opener) return;
    this.waiting.shift();
    const by = opener.webContents;
    this.opening = { request, by, url: request.url };
    // A page gone before it ran this fails it; its window's close puts the request back.
    by.executeJavaScript(`void window.open(${JSON.stringify(request.url)})`).catch(() => {});
  }

  private join(win: BrowserWindow): void {
    const contents = win.webContents;
    this.windows.add(win);
    contents.on('dom-ready', () => {
      this.ready.add(win);
      this.next();
    });
    contents.on('render-process-gone', () => {
      // Every window in this group shares one renderer process, so none of the survivors can run window.open.
      this.ready.clear();
      const o = this.opening;
      if (o) {
        this.opening = null;
        if (o.request.take) this.waiting.unshift(o.request);
      }
    });
    win.on('closed', () => {
      this.windows.delete(win);
      this.ready.delete(win);
      const o = this.opening;
      if (o?.by === contents) {
        this.opening = null;
        if (o.request.take) this.waiting.unshift(o.request);
      }
      this.next();
    });
  }
}
