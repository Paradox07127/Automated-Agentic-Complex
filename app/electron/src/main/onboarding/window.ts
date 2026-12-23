import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents } from 'electron';
import { i18n } from '../../common/i18n.ts';
import type { Handler } from '../../common/bridge.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { PageSession, pageSessionFor } from '../../common/page.ts';
import { segment } from '../../common/stack-source.ts';
import { parseJson } from '../../common/json.ts';
import { ORIGIN } from '../../common/ui.ts';
import { closeShortcut } from '../menus/app.ts';
import { fitArea } from '../main-window.ts';
import { configStore } from '../config-store.ts';
import { type CommandResult, LINK_TIMING, type LinkEvent } from '../renderer/link.ts';
import { insertPageChrome, pageWindowOptions, shellPlatform } from '../platform/index.ts';
import { guardWebContents, type WebGuardPorts } from '../web-guard.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

export type OnboardingDestination = 'home' | 'talk';

const DESTINATIONS: Record<OnboardingDestination, string | null> = { home: '/home', talk: null };

/** In the order the renderer's own greeting tries them. */
const GREETING_POOLS = ['user.greet', 'character.enter'];

interface GreetPorts {
  character(): string | null;
  agentd: Pick<AgentdApi, 'text'>;
  playChain(character: string, start: string): Promise<boolean>;
  log(line: string): void;
}

export async function greetOnDesktop(o: GreetPorts, destination: OnboardingDestination | null): Promise<void> {
  await greetingMotion(o);
  if (destination !== 'talk') return;
  const reply = await o.agentd.text('POST', '/character/greeting', {});
  if (reply.status !== 202) o.log(`ONBOARDING no opening line: ${reply.status} ${reply.body}`);
}

async function greetingMotion(o: GreetPorts): Promise<void> {
  const none = (why: string) => o.log(`ONBOARDING no greeting: ${why}`);
  const character = o.character(), id = character === null ? null : segment(character);
  if (character === null || id === null) return none('no character');
  const reply = await o.agentd.text('GET', `/characters/${id}/motion-groups`);
  if (reply.status !== 200) return none(`motion-groups ${reply.status}`);
  const pools = (parseJson(reply.body) as { pools?: Record<string, { pack?: { clip?: unknown }[] }> } | null)?.pools ?? {};
  const clip = GREETING_POOLS.map((key) => pools[key]?.pack?.[0]?.clip).find((c): c is string => typeof c === 'string' && c !== '');
  if (clip === undefined) return none('no clip');
  if (!await o.playChain(character, clip)) none('play_chain not sent');
}

interface ChainLink {
  playChain(playId: string, character: string, start: string, speed?: number, onResult?: (r: CommandResult) => void): boolean;
  on(listener: (e: LinkEvent) => void): () => void;
}

export function playToEnd(link: ChainLink, playId: string, character: string, start: string, log: (line: string) => void): Promise<boolean> {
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
  makeWindow(options: BrowserWindowConstructorOptions): BrowserWindow;
  served(): boolean;
  workArea(): { width: number; height: number };
  ops(): ReadonlyMap<string, Handler<PageSession>> | null;
  register(contents: WebContents, page: PageSession, ops: ReadonlyMap<string, Handler<PageSession>>): void;
  unregister(id: number): void;
  openMain(route: string): void;
  /** False on a test instance, whose windows must not take the focus from the user's app. */
  activate: boolean;
  guard: WebGuardPorts;
  log(line: string): void;
}

interface OnboardingWindow {
  firstRun(): boolean;
  begin(): void;
  end(destination: OnboardingDestination | null): void;
}

export function onboardingWindow(o: OnboardingWindowOptions): OnboardingWindow {
  let win: BrowserWindow | null = null;
  const front = (w: BrowserWindow) => (o.activate ? w.show() : w.showInactive());
  return {
    firstRun: () => configStore.readStrict(o.configPath).onboarding_done !== true,
    begin: () => {
      if (win) {
        if (win.isMinimized()) win.restore();
        front(win);
        return;
      }
      if (!o.served()) return o.log('onboarding: no built web UI');
      const ops = o.ops();
      if (!ops) return o.log('onboarding: no guide (config failed)');
      const platform = shellPlatform();
      const w = o.makeWindow(windowOptions(o.workArea(), platform));
      const contents = w.webContents, id = contents.id;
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
      win = w;
      o.log('ONBOARDING shown');
    },
    end: (destination) => {
      win?.close();
      const route = destination && DESTINATIONS[destination];
      if (route) o.openMain(route);
    },
  };
}
