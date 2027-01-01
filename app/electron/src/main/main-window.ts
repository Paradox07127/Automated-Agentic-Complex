// The main window: made by the first open. Its close hides it, so an open soon after shows the same page at once; later it is
// released. The same on macOS and Windows: the tray keeps the app running with no window shown.
import type { BrowserWindow, Rectangle } from 'electron';
import { Backoff } from '../common/agentd.ts';

/** A close of `win` hides it and calls `hidden`, unless `closes()`, as while the app quits. */
export function hideOnClose(win: Pick<BrowserWindow, 'on' | 'hide'>, closes: () => boolean, hidden: () => void): void {
  win.on('close', (e) => {
    if (closes()) return;
    e.preventDefault();
    win.hide();
    hidden();
  });
}

/** `closes`, and true while the page of `contents` is gone: shown again, the window would show it dead. */
export function closesOnceGone(contents: { on(event: 'render-process-gone' | 'did-start-loading', listener: () => void): unknown },
  closes: () => boolean): () => boolean {
  let gone = false;
  contents.on('render-process-gone', () => { gone = true; });
  contents.on('did-start-loading', () => { gone = false; });
  return () => gone || closes();
}

interface ReloadedWindow extends Pick<BrowserWindow, 'isDestroyed' | 'destroy'> {
  on(event: 'closed', listener: () => void): unknown;
  webContents: {
    on(event: 'render-process-gone', listener: (e: unknown, details: { reason: string; exitCode: number }) => void): unknown;
    on(event: 'did-start-loading', listener: () => void): unknown;
    getURL(): string;
    reload(): void;
    loadURL(url: string): Promise<void>;
  };
}

/** Loads the page of `win` again, at its address or else at `home`, after its process ended other than cleanly, each
 *  `Backoff`'s delay after the end as the child supervisors restart; once `Backoff` trips, destroys `win`, so the next open
 *  makes a new one. Each end is logged. */
export function reloadOnceGone(win: ReloadedWindow, home: string, log: (line: string) => void): void {
  const backoff = new Backoff(() => Date.now() / 1000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  win.webContents.on('render-process-gone', (_e, { reason, exitCode }) => {
    if (reason === 'clean-exit') return;
    const next = backoff.recordCrash(), gone = `page gone reason=${reason} exit=${exitCode}`;
    if (next === 'tripped') {
      log(`${gone}: ${Backoff.crashLimit} times in ${Backoff.window} s, window closed`);
      win.destroy();
      return;
    }
    log(`${gone}: loading again in ${next.retry} s`);
    timer = setTimeout(() => {
      if (win.isDestroyed()) return;
      backoff.recordStart();
      const url = win.webContents.getURL();
      if (url === '') void win.webContents.loadURL(home);
      else win.webContents.reload();
    }, next.retry * 1000);
  });
  win.webContents.on('did-start-loading', () => clearTimeout(timer));
  win.on('closed', () => clearTimeout(timer));
}

interface OpenedWindow extends Pick<BrowserWindow, 'show' | 'showInactive' | 'restore' | 'isMinimized' | 'destroy'> {
  once(event: 'ready-to-show', listener: () => void): unknown;
  on(event: 'closed', listener: () => void): unknown;
  webContents: { isCrashed(): boolean; getURL(): string; executeJavaScript(code: string): Promise<unknown> };
}

/** How long a closed window keeps its page. */
const KEPT_MS = 120_000;

/** The route in `url`'s hash without its one-use tokens, which are spent. */
function routeOf(url: string): string {
  const route = new URL(new URL(url).hash.slice(1), 'http://page');
  for (const token of ['import', 'drop']) route.searchParams.delete(token);
  return route.pathname + route.search;
}

/** `current()` is the main window while it lasts, made on `route` by `make`; `go` takes a made one there. `firstActivates:
 *  false` shows each window first without taking the front app. */
export function mainWindowOpener<W extends OpenedWindow>(o: { current: () => W | null; make: (route: string) => W;
  go: (win: W, route: string) => void; firstActivates: boolean }): { open(activate: boolean, route?: string): void; closed(): void } {
  const opens = new WeakMap<W, (activate: boolean) => void>();
  let last = '/', release: ReturnType<typeof setInterval> | undefined;
  const made = (route: string): W => {
    const win = o.make(route);
    let ready = false, first = true, asked = false;
    const show = () => {
      const front = asked && (o.firstActivates || !first);
      first = false;
      // show() leaves a minimized window in the Dock (the Windows taskbar).
      if (front && win.isMinimized()) win.restore();
      if (front) win.show();
      else win.showInactive();
    };
    win.once('ready-to-show', () => {
      ready = true;
      show();
    });
    win.on('closed', () => clearInterval(release));
    opens.set(win, (activate) => {
      asked = activate;
      if (ready) show();
    });
    return win;
  };
  return {
    /** Without a `route`, on the page the last window was released on. */
    open(activate, route) {
      clearInterval(release);
      release = undefined;
      let win = o.current();
      // A window whose page process is gone would show it dead.
      if (win?.webContents.isCrashed()) {
        win.destroy();
        win = null;
      }
      if (win === null) win = made(route ?? last);
      else if (route !== undefined) o.go(win, route);
      opens.get(win)!(activate);
    },
    /** The window was closed and is hidden: released after KEPT_MS, or as much later as its page is done with what it would lose. */
    closed() {
      const win = o.current()!;
      clearInterval(release);
      const mine = release = setInterval(() => {
        // web/src/shell/pageInUse.ts; a page that cannot answer is asked again.
        void win.webContents.executeJavaScript('window.pageInUse?.()').catch(() => true).then((inUse) => {
          if (inUse || release !== mine) return;
          last = routeOf(win.webContents.getURL());
          win.destroy();
        });
      }, KEPT_MS);
    },
  };
}

interface WindowSize { width: number; height: number; minWidth: number; minHeight: number }

/** `size` with no width wider and no height taller than `area`, so a window and its least size fit a small or highly
 *  scaled screen's work area. */
export function fitArea(size: WindowSize, area: { width: number; height: number }): WindowSize {
  return { width: Math.min(size.width, area.width), height: Math.min(size.height, area.height),
    minWidth: Math.min(size.minWidth, area.width), minHeight: Math.min(size.minHeight, area.height) };
}

/** Where the main window opens on a display whose work area is `area`: at `last`, its bounds before, when its title bar is
 *  there, else in the middle, as large as `last` or `size`; never larger than `area`. */
export function openBounds(last: Rectangle | null, size: { width: number; height: number }, area: Rectangle): Rectangle {
  const width = Math.min((last ?? size).width, area.width), height = Math.min((last ?? size).height, area.height);
  if (last) {
    const x = last.x + last.width / 2;
    if (x >= area.x && x < area.x + area.width && last.y >= area.y && last.y < area.y + area.height) {
      return { x: width < last.width ? area.x : last.x, y: height < last.height ? area.y : last.y, width, height };
    }
  }
  return { x: Math.round(area.x + (area.width - width) / 2), y: Math.round(area.y + (area.height - height) / 2), width, height };
}

/** The main window's size and least size, its frame included, on a display whose work area is `area`. `zoom`, 界面缩放 as a
 *  factor, takes room from the page: the least size grows with it. */
export function mainWindowSize(area: { width: number; height: number }, zoom: number): WindowSize {
  const grown = Math.max(zoom, 1);
  return fitArea({ width: 1385, height: 770, minWidth: Math.round(900 * grown), minHeight: Math.round(600 * grown) }, area);
}

/** `bounds` grown to the least size of `size`, and moved where that reaches past `area`; null when it is large enough. */
export function grownTo(bounds: Rectangle, size: WindowSize, area: Rectangle): Rectangle | null {
  const width = Math.max(bounds.width, size.minWidth), height = Math.max(bounds.height, size.minHeight);
  if (width === bounds.width && height === bounds.height) return null;
  return { width, height,
    x: width === bounds.width ? bounds.x : Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: height === bounds.height ? bounds.y : Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)) };
}

type StartupWindow = { open: 'main'; route: string } | { open: 'onboarding' } | { open: 'none' };

/** The window the app opens at launch: none on an ordinary launch, so starting at login shows nothing but her.
 *  `characters`: how many the loaded config.json names; `onboardingDone`: its `"onboarding_done": true`. */
export function startupWindow(s: { configError: boolean; characters: number; onboardingDone: boolean }): StartupWindow {
  if (s.configError) return { open: 'main', route: '/home' };
  if (!s.onboardingDone) return { open: 'onboarding' };
  // Without a character nothing shows on the desktop; the character page holds the import button.
  if (s.characters === 0) return { open: 'main', route: '/character' };
  return { open: 'none' };
}
