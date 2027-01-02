// What each page's WebContents gets: navigation stays on the UI scheme, with http(s) links handed to the system browser
// and no new windows; an edit menu only in text fields; the page's errors in `ui.log`.
import { appendFileSync, chmodSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { WebContents, WindowOpenHandlerResponse } from 'electron';
import type { ErrorInput } from '../common/error-record.ts';
import { parseJson } from '../common/json.ts';
import { editMenu, type EditItem, externalUrl, navigationAllowed, WEB_LOG, WebErrorLog } from '../common/web-guard.ts';
import { DEFAULT_WEB_LOGS_DIR } from './config.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import type { Fault } from '../../../../protocol/errors/fault.ts';

export interface WebGuardPorts {
  /** The pages' origin (ui.ts `ORIGIN`). */
  origin: string;
  /** Gets http and https URLs only. */
  openExternal(url: string): void;
  popUpMenu(contents: WebContents, items: EditItem[]): void;
  /** The pages' log (log.ts logPath `ui`). */
  uiLog: string;
  /** With pages from the vite dev server: gets its client's `[vite] …` console lines, prefixed with the surface. */
  devLog?: (line: string) => void;
  /** Gets each exception of the page (log.ts recordError). */
  recordError: (e: ErrorInput) => void;
}

/** How long a page stays unresponsive before it is an error: one that a sleep or a system dialog held answers sooner. */
const HUNG_MS = 10_000;
const hungPages = new WeakSet<WebContents>();

/** Ends a page that answers nothing. macOS tells of it as `killed`, like a page that another program ended. */
export function endHungPage(contents: WebContents): void {
  hungPages.add(contents);
  contents.forcefullyCrashRenderer();
}

/** A console error that is a page's exception: the page's `page_exception: <message>\n<its fault as JSON>\n<first component frame>…`
 *  (web/src/shell/pageException.ts), or an uncaught one with its source; null for any other. */
function pageException(message: string, source: string): ErrorInput | null {
  const [first = '', second = '', third = ''] = message.split('\n');
  if (first.startsWith('page_exception: ')) {
    const fault = asObject(parseJson(second)) as Fault | null;
    return { component: 'page', code: 'page_exception', message: first.slice('page_exception: '.length), detail: third.trim(), ...(fault && { fault }) };
  }
  if (first.startsWith('Uncaught ')) return { component: 'page', code: 'page_exception', message: first, detail: source };
  return null;
}

/** The installed page log lives outside the shell log directory that prepareLogs maintains. */
function prepareUiLog(path: string): void {
  if (!path) return;
  const dir = dirname(path);
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    if (dir === DEFAULT_WEB_LOGS_DIR) chmodSync(dir, 0o700);
    for (const file of [path, `${path}.1`]) {
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) chmodSync(file, 0o600);
    }
  } catch { /* a missing or inaccessible log must not prevent a page opening */ }
}

/** Appends to `path`, first moving it to `<path>.1` once it has reached `maxFileBytes`. */
function appendUiLog(path: string, line: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file && !file.isFile()) return;
    if (file && file.size >= WEB_LOG.maxFileBytes) {
      rmSync(`${path}.1`, { force: true });
      renameSync(path, `${path}.1`);
    }
    appendFileSync(path, line, { mode: 0o600 });
  } catch { /* a page's error line is not worth failing for */ }
}

/** `surface` is the page's entry, `main` or `stack`; `opens` answers a window.open the page may make (desktop/group.ts),
 *  null for any other. */
export function guardWebContents(contents: WebContents, surface: string, ports: WebGuardPorts,
  opens?: (url: string) => WindowOpenHandlerResponse | null): void {
  contents.on('will-frame-navigate', (e) => {
    if (navigationAllowed(e.url, ports.origin)) return;
    e.preventDefault();
    if (e.isMainFrame && externalUrl(e.url)) ports.openExternal(e.url);
  });
  contents.setWindowOpenHandler(({ url }) => {
    const allowed = opens?.(url);
    if (allowed) return allowed;
    if (!navigationAllowed(url, ports.origin) && externalUrl(url)) ports.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('context-menu', (_e, params) => {
    const items = editMenu(params);
    if (items.length > 0) ports.popUpMenu(contents, items);
  });
  contents.on('render-process-gone', (_e, { reason, exitCode }) => {
    const hung = hungPages.delete(contents);
    if (reason !== 'clean-exit' && (hung || reason !== 'killed')) ports.recordError({ component: 'shell', code: 'shell_process_gone', message: `page ${surface} ${reason} status=${exitCode}`,
      req: `page.${surface}`, exit: exitCode, fault: { cause: hung ? 'timed_out' : reason === 'oom' ? 'out_of_memory' : 'crashed' } });
  });
  let hung: NodeJS.Timeout | undefined;
  contents.on('unresponsive', () => {
    clearTimeout(hung);
    hung = setTimeout(() => ports.recordError({ component: 'shell', code: 'shell_process_gone', message: `page ${surface} unresponsive`, req: `page.${surface}`, fault: { cause: 'timed_out' } }), HUNG_MS);
  });
  for (const over of ['responsive', 'render-process-gone', 'destroyed'] as const) contents.on(over as 'responsive', () => clearTimeout(hung));
  prepareUiLog(ports.uiLog);
  const log = new WebErrorLog(surface, (line) => appendUiLog(ports.uiLog, line));
  contents.on('console-message', (e) => {
    if (ports.devLog && e.message.startsWith('[vite]')) ports.devLog(`DEV_WEB ${surface} ${e.message}`);
    if (e.level !== 'error') return;
    const exception = pageException(e.message, `${e.sourceId}:${e.lineNumber}`);
    if (exception) ports.recordError(exception);
    const url = contents.getURL(), hash = url.indexOf('#');
    log.record(`${e.message}\n${e.sourceId}:${e.lineNumber}`, hash < 0 ? '' : url.slice(hash + 1), Date.now());
  });
}
