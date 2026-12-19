// The main window: made hidden ahead of the first open, so an open only shows it; its close hides it, so the next open shows
// the same page (its route, scroll and drafts) at once. The same on macOS and Windows: the tray keeps the app running with no
// window shown.
import type { BrowserWindow } from 'electron';

/** A close of `win` hides it unless `closes()`, as while the app quits. */
export function hideOnClose(win: Pick<BrowserWindow, 'on' | 'hide'>, closes: () => boolean): void {
  win.on('close', (e) => {
    if (closes()) return;
    e.preventDefault();
    win.hide();
  });
}

interface OpenedWindow extends Pick<BrowserWindow, 'show' | 'showInactive' | 'restore' | 'isMinimized'> {
  once(event: 'ready-to-show', listener: () => void): unknown;
  webContents: { once(event: 'did-stop-loading', listener: () => void): unknown };
}

/** `current()` is the main window while it lasts, made by `make(prepared)`; `prepared` makes it ahead of an open, painting
 *  nothing while hidden (`paintWhenInitiallyHidden: false`), so its page is throttled as a hidden one. `firstActivates: false`
 *  shows each window first without taking the front app. */
export function mainWindowOpener<W extends OpenedWindow>(current: () => W | null, make: (prepared: boolean) => W,
  firstActivates: boolean): { prepare(): void; open(activate: boolean): void } {
  const opens = new WeakMap<W, (activate: boolean) => void>();
  const made = (prepared: boolean): W => {
    const win = make(prepared);
    let ready = false, first = true, asked: boolean | null = null;
    const show = (activate: boolean) => {
      const front = activate && (firstActivates || !first);
      first = false;
      // show() leaves a minimized window in the Dock (the Windows taskbar).
      if (front && win.isMinimized()) win.restore();
      if (front) win.show();
      else win.showInactive();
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
