// The BrowserWindow behind main-window.ts's rules: its page and keys, and the place the user left it for the next one.
import { app, BrowserWindow, type Rectangle, screen, type WebContents } from 'electron';
import type { PageSession } from '../common/page.ts';
import { ORIGIN } from '../common/ui.ts';
import { closesOnceGone, grownTo, hideOnClose, mainWindowOpener, mainWindowSize, openBounds, reloadOnceGone } from './main-window.ts';
import { closeShortcut, pageShortcut } from './menus/app.ts';
import type { OnboardingWindowOptions } from './onboarding/window.ts';
import { windowPage } from './page-session.ts';
import { insertPageChrome, shellPlatform, traits } from './platform/index.ts';
import { guardWebContents } from './web-guard.ts';

interface MainWindowOptions extends Pick<OnboardingWindowOptions, 'keys' | 'ground' | 'pagePreferences' | 'appearance' | 'unregister' | 'activate' | 'guard' | 'companionLog'> {
  /** 界面缩放 as it is saved now, a factor. */
  zoom(): number;
  /** The page in place of the web UI, which gets no bridge; null with a web UI. */
  missingPage(): string | null;
  register(contents: WebContents, page: PageSession): void;
  /** Runs before each end of the page's document. */
  ending(): void;
  /** Its page would lose something hidden: a close ends it. */
  closes(): boolean;
  closed(): void;
}

interface MainWindow {
  readonly window: BrowserWindow | null;
  /** Brings it front, on `route` (without `#`) when given. `activate: false` is the agent's entry: shown without taking the
   *  focus, and a focused main window keeps its page. */
  open(route?: string, activate?: boolean): void;
  /** Gives the open window the least size 界面缩放 needs on its display, and grows one that is smaller. */
  fit(): void;
}

/** The work area of the display the pointer is on. */
const pointerArea = (): Rectangle => screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;

export function shellMainWindow(o: MainWindowOptions): MainWindow {
  let current: { win: BrowserWindow; page: PageSession } | null = null;
  /** Where the user left it at its last close; null before one. */
  let place: { bounds: Rectangle; maximized: boolean } | null = null;
  /** Every quit (the menus' 退出, Cmd+Q, a signal, an update, the system's shutdown on macOS) passes `before-quit` before it
   *  closes the windows: the main window then closes instead of hiding. */
  let quitting = false;
  app.on('before-quit', () => { quitting = true; });
  const make = (route: string): BrowserWindow => {
    const platform = shellPlatform(), missing = o.missingPage();
    const area = pointerArea(), size = mainWindowSize(area, o.zoom());
    const win = new BrowserWindow({
      ...size, ...openBounds(place?.bounds ?? null, size, area),
      show: false, title: 'Agentic Complex', ...traits().pageWindow, ...o.ground(), webPreferences: { ...o.pagePreferences(), backgroundThrottling: true },
    });
    const contents = win.webContents, id = contents.id;
    insertPageChrome(contents);
    contents.on('dom-ready', () => o.appearance());
    // Windows shows no menu bar to hold the app menu's page and close keys.
    contents.on('before-input-event', (e, input) => {
      if (closeShortcut(platform, input, o.keys())) {
        e.preventDefault();
        win.close();
        return;
      }
      const route = pageShortcut(platform, input, o.keys());
      if (route === null) return;
      e.preventDefault();
      open(route);
    });
    const page = windowPage(win, o.ending);
    if (missing === null) {
      o.register(contents, page);
      guardWebContents(contents, 'main', o.guard);
    }
    reloadOnceGone(win, missing ?? `${ORIGIN}/main.html`, (line) => o.companionLog(`main window ${line}`));
    win.on('unresponsive', () => o.companionLog('main window page unresponsive'));
    // A hidden page would keep its live capture of the screen running; macOS leaves a hidden fullscreen window's Space black.
    hideOnClose(win, closesOnceGone(contents, () => quitting || o.closes() || win.isFullScreen()), () => {
      place = { bounds: win.getNormalBounds(), maximized: win.isMaximized() };
      opener.closed();
    });
    // maximize() shows a hidden window.
    if (place?.maximized) win.once('show', () => win.maximize());
    // Windows ends the session without `before-quit` (Electron's note on the event): a hide must not hold up its closes.
    win.on('query-session-end', () => { quitting = true; });
    win.on('closed', () => {
      o.unregister(id);
      if (current?.win === win) current = null;
      o.closed();
    });
    void win.loadURL(missing ?? `${ORIGIN}/main.html#${route}`);
    current = { win, page };
    return win;
  };
  const opener = mainWindowOpener({ current: () => current?.win ?? null, make, go: (_win, route) => current?.page.pushRoute(route), firstActivates: o.activate });
  function open(route?: string, activate = true): void {
    if (!activate && current?.win.isFocused()) return;
    const win = current?.win;
    // A closed one is only hidden for a while. setBounds() would end a maximized window's state on Windows.
    if (win && !win.isVisible() && !win.isMinimized() && !win.isMaximized()) {
      const area = pointerArea(), { minWidth, minHeight } = mainWindowSize(area, o.zoom());
      win.setMinimumSize(minWidth, minHeight);
      win.setBounds(openBounds(win.getBounds(), win.getBounds(), area));
      fit();
    }
    opener.open(activate, route);
  }
  function fit(): void {
    if (!current) return;
    const { win } = current, bounds = win.getBounds(), area = screen.getDisplayMatching(bounds).workArea, size = mainWindowSize(area, o.zoom());
    win.setMinimumSize(size.minWidth, size.minHeight);
    const to = grownTo(bounds, size, area);
    if (to) win.setBounds(to);
  }
  return { get window() { return current?.win ?? null; }, open, fit };
}
