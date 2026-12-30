import { BrowserWindow, type BrowserWindowConstructorOptions, type WebContents, type WebPreferences } from 'electron';
import { i18n } from '../../common/i18n.ts';
import type { Handler } from '../../common/bridge.ts';
import type { PageSession } from '../../common/page.ts';
import { ORIGIN } from '../../common/ui.ts';
import { closeShortcut } from '../menus/app.ts';
import { fitArea, reloadOnceGone } from '../main-window.ts';
import { windowPage } from '../page-session.ts';
import { configStore } from '../config-store.ts';
import { type OpsContext, registry } from '../ops/index.ts';
import { insertPageChrome, shellPlatform, traits } from '../platform/index.ts';
import { guardWebContents, type WebGuardPorts } from '../web-guard.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** px a title bar and the borders take on either system. */
const FRAME = 48;

function windowOptions(area: { width: number; height: number }, platform: ShellPlatform): BrowserWindowConstructorOptions {
  const minWidth = 900, minHeight = 560;
  return {
    // The sizes are the page's (`useContentSize`).
    ...fitArea({ width: Math.max(minWidth, Math.min(1080, area.width - FRAME)), height: Math.max(minHeight, Math.min(760, area.height - FRAME)),
      minWidth, minHeight }, { width: area.width - FRAME, height: area.height - FRAME }),
    useContentSize: true, title: i18n.t('appMain:onboarding.title'), resizable: true, maximizable: false, fullscreenable: false,
    minimizable: true, closable: true, show: false,
    ...traits(platform).pageWindow,
  };
}

export interface OnboardingWindowOptions {
  configPath: string;
  /** The window's background as the settings have it now. */
  ground(): BrowserWindowConstructorOptions;
  pagePreferences(): WebPreferences;
  /** The page is up: gives the window the saved appearance. */
  appearance(): void;
  served(): boolean;
  workArea(): { width: number; height: number };
  /** Null when config.json did not load. */
  context(): OpsContext | null;
  desktopState: Handler<PageSession>;
  register(contents: WebContents, page: PageSession, ops: ReadonlyMap<string, Handler<PageSession>>): void;
  unregister(id: number): void;
  /** common/settings.ts `windowHotkeys` of config.json as saved now. */
  keys(): Record<string, string>;
  openMain(route: string): void;
  /** Has her greet on the desktop. */
  greet(): void;
  /** False on a test instance, whose windows must not take the focus from the user's app. */
  activate: boolean;
  guard: WebGuardPorts;
  log(line: string): void;
  companionLog(line: string): void;
}

interface OnboardingWindow {
  readonly window: BrowserWindow | null;
  firstRun(): boolean;
  begin(): void;
  end(completed: boolean): void;
}

export function onboardingWindow(o: OnboardingWindowOptions): OnboardingWindow {
  let win: BrowserWindow | null = null;
  /** Made at the first open and kept: a registry's feed source stays subscribed to the store. */
  let ops: ReadonlyMap<string, Handler<PageSession>> | null = null;
  const front = (w: BrowserWindow) => (o.activate ? w.show() : w.showInactive());
  return {
    get window() { return win; },
    firstRun: () => configStore.readStrict(o.configPath).onboarding_done !== true,
    begin: () => {
      if (win) {
        if (win.isMinimized()) win.restore();
        front(win);
        return;
      }
      if (!o.served()) return o.log('onboarding: no built web UI');
      if (!ops) {
        const ctx = o.context();
        if (!ctx) return o.log('onboarding: no guide (config failed)');
        ops = new Map([...registry(ctx), ['desktop.onState', o.desktopState]]);
      }
      const platform = shellPlatform();
      const w = win = new BrowserWindow({ ...windowOptions(o.workArea(), platform), ...o.ground(), webPreferences: o.pagePreferences() });
      const contents = w.webContents, id = contents.id;
      contents.on('dom-ready', () => o.appearance());
      reloadOnceGone(w, `${ORIGIN}/main.html#/onboarding`, (line) => o.companionLog(`guide window ${line}`));
      insertPageChrome(contents, platform);
      const page = windowPage(w);
      o.register(contents, page, ops);
      guardWebContents(contents, 'main', o.guard);
      contents.on('before-input-event', (e, input) => {
        if (!closeShortcut(platform, input, o.keys())) return;
        e.preventDefault();
        w.close();
      });
      // The page's <title> does not replace the window's.
      w.on('page-title-updated', (e) => e.preventDefault());
      w.on('closed', () => {
        o.unregister(id);
        win = null;
      });
      w.once('ready-to-show', () => front(w));
      void w.loadURL(`${ORIGIN}/main.html#/onboarding`);
      w.center();
      o.log('ONBOARDING shown');
    },
    end: (completed) => {
      win?.close();
      if (!completed) return;
      o.openMain('/home');
      o.greet();
    },
  };
}
