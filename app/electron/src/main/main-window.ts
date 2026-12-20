// The main window: made hidden ahead of the first open, so an open only shows it; its close hides it, so the next open shows
// the same page (its route, scroll and drafts) at once. The same on macOS and Windows: the tray keeps the app running with no
// window shown.
import type { BrowserWindow, Rectangle } from 'electron';

/** A close of `win` hides it unless `closes()`, as while the app quits. */
export function hideOnClose(win: Pick<BrowserWindow, 'on' | 'hide'>, closes: () => boolean): void {
  win.on('close', (e) => {
    if (closes()) return;
    e.preventDefault();
    win.hide();
  });
}

/** `closes`, and true once the page of `contents` is gone: shown again, the window would show it dead. */
export function closesOnceGone(contents: { on(event: 'render-process-gone', listener: () => void): unknown },
  closes: () => boolean): () => boolean {
  let gone = false;
  contents.on('render-process-gone', () => { gone = true; });
  return () => gone || closes();
}

interface OpenedWindow extends Pick<BrowserWindow, 'show' | 'showInactive' | 'restore' | 'isMinimized' | 'setOpacity' | 'isDestroyed'> {
  once(event: 'ready-to-show', listener: () => void): unknown;
  on(event: 'hide' | 'closed', listener: () => void): unknown;
  webContents: {
    once(event: 'did-stop-loading', listener: () => void): unknown;
    executeJavaScript(code: string): Promise<unknown>;
    capturePage(rect: Rectangle, options: { stayHidden: boolean }): Promise<unknown>;
    setBackgroundThrottling?(allowed: boolean): void;
  };
}

/** A window hidden this long gives up what its last frame holds in the GPU process. */
const RELEASE_AFTER_MS = 10_000;
/** How long a released window waits, clear, for its page's first frame before it shows whatever it has. */
const DRAWN_WAIT_MS = 1000;
const ONE_PIXEL: Rectangle = { x: 0, y: 0, width: 1, height: 1 };
const DROP = `document.body.style.contentVisibility = 'hidden'`, RESTORE = `document.body.style.contentVisibility = ''`;
// The page's fourth frame begins only after the compositor took its first one whole, so a frame drawn after it has the content.
const FOUR_FRAMES = `new Promise((done) => { let left = 4; const next = () => (--left ? requestAnimationFrame(next) : done()); requestAnimationFrame(next); })`;

/** `current()` is the main window while it lasts, made by `make(prepared)`; `prepared` makes it ahead of an open, painting
 *  nothing while hidden (`paintWhenInitiallyHidden: false`), so its page is throttled as a hidden one. `firstActivates: false`
 *  shows each window first without taking the front app. */
export function mainWindowOpener<W extends OpenedWindow>(current: () => W | null, make: (prepared: boolean) => W,
  firstActivates: boolean): { prepare(): void; open(activate: boolean): void } {
  const opens = new WeakMap<W, (activate: boolean) => void>();
  const made = (prepared: boolean): W => {
    const win = make(prepared);
    let ready = false, first = true, asked: boolean | null = null;
    // The GPU process keeps all that the last frame of a hidden window drew. Hidden for RELEASE_AFTER_MS, the page draws one
    // frame with no content (`stayHidden`: its document sees no visibility change) and takes the content back undrawn.
    let timer: ReturnType<typeof setTimeout> | null = null, releasing: Promise<void> | null = null, released = false;
    const page = win.webContents;
    if (prepared) page.setBackgroundThrottling?.(true);
    win.on('hide', () => {
      page.setBackgroundThrottling?.(true);
      if (released || releasing !== null) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        released = true;
        releasing = (async () => {
          try {
            await page.executeJavaScript(DROP);
            await page.capturePage(ONE_PIXEL, { stayHidden: true });
          } finally {
            if (!win.isDestroyed()) await page.executeJavaScript(RESTORE);
          }
          // A window closed or a page gone on the way has nothing left to restore.
        })().catch(() => {}).then(() => { releasing = null; });
      }, RELEASE_AFTER_MS);
    });
    win.on('closed', () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    });
    const show = (activate: boolean) => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      // Shown between the two steps, the window would show the page with no content.
      if (releasing) return void releasing.then(() => { if (!win.isDestroyed()) show(activate); });
      const front = activate && (firstActivates || !first);
      first = false;
      // A released window's last frame is the empty one: it stays clear until the page has drawn its content again.
      const clear = released;
      released = false;
      if (clear) win.setOpacity(0);
      // show() leaves a minimized window in the Dock (the Windows taskbar).
      if (front && win.isMinimized()) win.restore();
      if (front) win.show();
      else win.showInactive();
      if (clear) {
        // An inactive window under others is throttled and draws no frames: unthrottled until its content is back.
        page.setBackgroundThrottling?.(false);
        const drawn = page.executeJavaScript(FOUR_FRAMES).then(() => page.capturePage(ONE_PIXEL, { stayHidden: false })).catch(() => {});
        void Promise.race([drawn, new Promise((r) => setTimeout(r, DRAWN_WAIT_MS))]).then(() => {
          if (win.isDestroyed()) return;
          win.setOpacity(1);
          page.setBackgroundThrottling?.(true);
        });
      }
    };
    const loaded = () => {
      ready = true;
      if (asked !== null) show(asked);
    };
    // A window that paints nothing while hidden has no ready-to-show.
    if (prepared) win.webContents.once('did-stop-loading', loaded);
    else win.once('ready-to-show', loaded);
    opens.set(win, (activate) => {
      if (ready) show(activate);
      else asked = activate;
    });
    return win;
  };
  return {
    prepare() {
      if (current() === null) made(true);
    },
    open(activate) {
      const win = current() ?? made(false);
      opens.get(win)!(activate);
    },
  };
}
