// The main window's close: it hides, so the next open shows the same page (its route, scroll and drafts) at once; hidden
// HIDDEN_LIFE_MS it is destroyed. The same on macOS and Windows: the tray keeps the app running with no window shown.
import type { BrowserWindow } from 'electron';

export const HIDDEN_LIFE_MS = 10 * 60_000;

/** A close of `win` hides it unless `closes()`, as while the app quits. */
export function hideOnClose(win: Pick<BrowserWindow, 'on' | 'hide' | 'destroy' | 'isDestroyed'>, closes: () => boolean): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  win.on('close', (e) => {
    if (closes()) return;
    e.preventDefault();
    win.hide();
    cancel();
    timer = setTimeout(() => {
      timer = null;
      if (!win.isDestroyed()) win.destroy();
    }, HIDDEN_LIFE_MS);
  });
  win.on('show', cancel);
  win.on('closed', cancel);
}
