import type { BrowserWindow } from 'electron';
import { type PageSession, pageSessionFor } from '../common/page.ts';

/** The session of `win`'s page; it ends with each document: a navigation, a crash or the close. `ending` runs before each end. */
export function windowPage(win: Pick<BrowserWindow, 'webContents' | 'on'>, ending?: () => void): PageSession {
  const page = pageSessionFor(win.webContents);
  const end = () => {
    ending?.();
    page.end();
  };
  win.webContents.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument) end(); });
  win.webContents.on('render-process-gone', end);
  win.on('closed', end);
  return page;
}
