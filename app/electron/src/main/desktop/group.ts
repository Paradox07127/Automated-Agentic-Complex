// One page process for the group: `window.open` keeps the new page in its opener's process.
import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents, WindowOpenHandlerResponse } from 'electron';
import type { PanelKind } from '../../common/desktop-layout.ts';
import type { Cancel } from '../../common/page.ts';
import { endHungPage } from '../web-guard.ts';

/** Longer than a cold load: a page that did nothing by then hangs. */
export const HANG_MS = 10_000;

export type TakeWindow = (win: BrowserWindow, loading: boolean) => void;

export interface GroupPorts {
  /** A new object at each call: two windows must not share one. */
  options(): BrowserWindowConstructorOptions;
  make(kind: PanelKind, options: BrowserWindowConstructorOptions): BrowserWindow;
}

interface Request { kind: PanelKind; url: string; take: TakeWindow | null }

export class PanelGroup {
  private readonly ports: GroupPorts;
  private readonly windows = new Set<BrowserWindow>();
  private readonly ready = new Set<BrowserWindow>();
  private readonly waiting: Request[] = [];
  private opening: { request: Request; by: WebContents; url: string | null } | null = null;

  constructor(ports: GroupPorts) {
    this.ports = ports;
  }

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

  /** Ends the page process if it hangs; its windows are then made again as after a crash. */
  check(): void {
    const [win] = this.ready.size > 0 ? this.ready : this.windows;
    if (win) this.run(win, '0');
  }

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
    this.opening = { request, by: opener.webContents, url: request.url };
    this.run(opener, `void window.open(${JSON.stringify(request.url)})`);
  }

  /** A script waits for its page to load. */
  private run(win: BrowserWindow, script: string): void {
    const contents = win.webContents;
    const hung = setTimeout(() => endHungPage(contents), HANG_MS);
    const done = () => {
      clearTimeout(hung);
      win.off('closed', done);
    };
    win.on('closed', done);
    // A page gone before it ran this fails it; its window's close puts the request back.
    contents.executeJavaScript(script).then(done, done);
  }

  private join(win: BrowserWindow): void {
    const contents = win.webContents;
    this.windows.add(win);
    contents.on('dom-ready', () => {
      this.ready.add(win);
      this.next();
    });
    contents.on('render-process-gone', () => {
      // The group's windows share one renderer process: no survivor can run window.open.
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
