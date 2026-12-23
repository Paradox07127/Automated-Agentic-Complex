import { randomUUID } from 'node:crypto';
import { BrowserWindow, type BrowserWindowConstructorOptions, type WebContents, type WebPreferences } from 'electron';
import { i18n } from '../../common/i18n.ts';
import type { Handler } from '../../common/bridge.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { PageSession, pageSessionFor } from '../../common/page.ts';
import { segment } from '../../common/stack-source.ts';
import { parseJson } from '../../common/json.ts';
import { ORIGIN } from '../../common/ui.ts';
import { closeShortcut } from '../menus/app.ts';
import { fitArea, reloadOnceGone } from '../main-window.ts';
import { configStore } from '../config-store.ts';
import { type OpsContext, registry } from '../ops/index.ts';
import { newGuide } from '../ops/onboarding.ts';
import { type HostLink, LINK_TIMING } from '../renderer/link.ts';
import { insertPageChrome, pageWindowOptions, shellPlatform } from '../platform/index.ts';
import { guardWebContents, type WebGuardPorts } from '../web-guard.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

export type OnboardingDestination = 'home' | 'talk';

const DESTINATIONS: Record<OnboardingDestination, string | null> = { home: '/home', talk: null };

/** In the order the renderer's own greeting tries them. */
const GREETING_POOLS = ['user.greet', 'character.enter'];

export async function greetOnDesktop(link: HostLink, agentd: Pick<AgentdApi, 'text'>, log: (line: string) => void,
  destination: OnboardingDestination | null): Promise<void> {
  try {
    await greetingMotion(link, agentd, log);
    if (destination !== 'talk') return;
    const reply = await agentd.text('POST', '/character/greeting', {});
    if (reply.status !== 202) log(`ONBOARDING no opening line: ${reply.status} ${reply.body}`);
  } catch (e) {
    log(`ONBOARDING greeting failed: ${errorText(e)}`);
  }
}

async function greetingMotion(link: HostLink, agentd: Pick<AgentdApi, 'text'>, log: (line: string) => void): Promise<void> {
  const none = (why: string) => log(`ONBOARDING no greeting: ${why}`);
  const character = link.currentCharacter, id = character === null ? null : segment(character);
  if (character === null || id === null) return none('no character');
  const reply = await agentd.text('GET', `/characters/${id}/motion-groups`);
  if (reply.status !== 200) return none(`motion-groups ${reply.status}`);
  const pools = (parseJson(reply.body) as { pools?: Record<string, { pack?: { clip?: unknown }[] }> } | null)?.pools ?? {};
  const clip = GREETING_POOLS.map((key) => pools[key]?.pack?.[0]?.clip).find((c): c is string => typeof c === 'string' && c !== '');
  if (clip === undefined) return none('no clip');
  if (!await playToEnd(link, character, clip, log)) none('play_chain not sent');
}

function playToEnd(link: HostLink, character: string, start: string, log: (line: string) => void): Promise<boolean> {
  const playId = randomUUID();
  return new Promise((resolve) => {
    let off = () => {};
    const over = (sent: boolean) => {
      clearTimeout(timer);
      off();
      resolve(sent);
    };
    const timer = setTimeout(() => over(true), LINK_TIMING.playStart * 1000);
    off = link.on((e) => {
      const m = e.kind === 'message' ? e.message : null;
      if (e.kind === 'lost' || m?.type === 'action_played' && m.play_id === playId && m.phase !== 'started') over(true);
    });
    if (!link.playChain(playId, character, start, 1, (r) => {
      if (r.ok) return;
      log(`ONBOARDING greeting refused: ${r.reason}`);
      over(true);
    })) over(false);
  });
}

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
    ...pageWindowOptions(platform),
  };
}

interface OnboardingWindowOptions {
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
  openMain(route: string): void;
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
  end(destination: OnboardingDestination | null): void;
}

export function onboardingWindow(o: OnboardingWindowOptions): OnboardingWindow {
  let win: BrowserWindow | null = null;
  /** Made at the first open and kept: a registry's feed source stays subscribed to the store. */
  let kept: { ctx: OpsContext; ops: ReadonlyMap<string, Handler<PageSession>> } | null = null;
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
      if (!kept) {
        const ctx = o.context();
        if (!ctx) return o.log('onboarding: no guide (config failed)');
        kept = { ctx, ops: new Map([...registry(ctx), ['desktop.onState', o.desktopState]]) };
      }
      const ops = newGuide(kept.ops, kept.ctx);
      const platform = shellPlatform();
      const w = win = new BrowserWindow({ ...windowOptions(o.workArea(), platform), ...o.ground(), webPreferences: o.pagePreferences() });
      const contents = w.webContents, id = contents.id;
      contents.on('dom-ready', () => o.appearance());
      reloadOnceGone(w, `${ORIGIN}/main.html#/onboarding`, (line) => o.companionLog(`guide window ${line}`));
      insertPageChrome(contents, platform);
      const page = pageSessionFor(contents);
      o.register(contents, page, ops);
      guardWebContents(contents, 'main', o.guard);
      contents.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument) page.end(); });
      contents.on('render-process-gone', () => page.end());
      contents.on('before-input-event', (e, input) => {
        if (!closeShortcut(platform, input)) return;
        e.preventDefault();
        w.close();
      });
      // The page's <title> does not replace the window's.
      w.on('page-title-updated', (e) => e.preventDefault());
      w.on('closed', () => {
        page.end();
        o.unregister(id);
        win = null;
      });
      w.once('ready-to-show', () => front(w));
      void w.loadURL(`${ORIGIN}/main.html#/onboarding`);
      w.center();
      o.log('ONBOARDING shown');
    },
    end: (destination) => {
      win?.close();
      const route = destination && DESTINATIONS[destination];
      if (route) o.openMain(route);
    },
  };
}
