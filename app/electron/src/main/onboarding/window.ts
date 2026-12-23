// The first-run guide in its own window:
// `main.html#/onboarding` on the `onboarding` surface, opened at launch while config.json has no `"onboarding_done": true`
// and from `app.action('open_onboarding')`. 「完成」 and 「跳过引导」 close it, 「打开主窗口」 then opens the main window at
// 主页; the close button only closes it, so it opens again next launch.
import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents } from 'electron';
import { i18n } from '../../common/i18n.ts';
import type { Handler } from '../../common/bridge.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { PageSession, pageSessionFor } from '../../common/page.ts';
import { segment } from '../../common/stack-source.ts';
import { ORIGIN } from '../../common/ui.ts';
import { closeShortcut } from '../menus/app.ts';
import { fitArea } from '../main-window.ts';
import { configStore } from '../config-store.ts';
import { type CommandResult, LINK_TIMING, type LinkEvent } from '../renderer/link.ts';
import { insertPageChrome, pageWindowOptions, shellPlatform } from '../platform/index.ts';
import { guardWebContents, type WebGuardPorts } from '../web-guard.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

export type OnboardingDestination = 'home' | 'talk';

/** The main window's route each end opens; `talk` opens none: the desktop's 快速输入 opens beside her instead. */
const DESTINATIONS: Record<OnboardingDestination, string | null> = { home: '/home', talk: null };

/** The pools the renderer's own greeting plays, in order. */
const GREETING_POOLS = ['user.greet', 'character.enter'];

export interface GreetPorts {
  /** Her current character; null while none is loaded. */
  character(): string | null;
  agentd: Pick<AgentdApi, 'text'>;
  /** `play_chain` from `start`, resolved once it is over (`playToEnd`); false when it was not sent. */
  playChain(character: string, start: string): Promise<boolean>;
  log(line: string): void;
}

/** Her greeting once on the desktop when the guide completes; after 「和她说句话」 (`talk`), once it is over, her opening
 *  line (agentd `POST /character/greeting`). */
export async function greetOnDesktop(o: GreetPorts, destination: OnboardingDestination | null): Promise<void> {
  await greetingMotion(o);
  if (destination !== 'talk') return;
  const reply = await o.agentd.text('POST', '/character/greeting', {});
  if (reply.status !== 202) o.log(`ONBOARDING no opening line: ${reply.status} ${reply.body}`);
}

/** The chain from the first clip her pack puts in `user.greet`, else in `character.enter`
 *  (`GET /characters/:id/motion-groups`). A character without one does nothing. */
async function greetingMotion(o: GreetPorts): Promise<void> {
  const none = (why: string) => o.log(`ONBOARDING no greeting: ${why}`);
  const character = o.character(), id = character === null ? null : segment(character);
  if (character === null || id === null) return none('no character');
  const reply = await o.agentd.text('GET', `/characters/${id}/motion-groups`);
  if (reply.status !== 200) return none(`motion-groups ${reply.status}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.body);
  } catch {
    return none('motion-groups bad json');
  }
  const pools = (parsed as { pools?: Record<string, { pack?: { clip?: unknown }[] }> } | null)?.pools ?? {};
  const clip = GREETING_POOLS.map((key) => pools[key]?.pack?.[0]?.clip).find((c): c is string => typeof c === 'string' && c !== '');
  if (clip === undefined) return none('no clip');
  if (!await o.playChain(character, clip)) none('play_chain not sent');
}

/** What of the C3 link `playToEnd` uses (renderer/link.ts HostLink). */
export interface ChainLink {
  playChain(playId: string, character: string, start: string, speed?: number, onResult?: (r: CommandResult) => void): boolean;
  on(listener: (e: LinkEvent) => void): () => void;
}

/** Sends `play_chain`; true once its `action_played` is past `started`, its `ack` refuses it, the link is lost or
 *  `LINK_TIMING.playStart` has passed; false at once when it was not sent. */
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

/** The room a title bar and the window's borders take on either system. */
const FRAME = 48;

/** Resizable, closable and miniaturizable; 1080×760 or less, so the window with its frame fits `area` (a work area), and
 *  the page scrolls what does not fit. On macOS the page draws up to the top edge and its top bar holds the traffic lights,
 *  as in the main window; Windows keeps the system frame. */
function windowOptions(area: { width: number; height: number }, platform: ShellPlatform): BrowserWindowConstructorOptions {
  const minWidth = 900, minHeight = 560;
  return {
    // The sizes are the page's (`useContentSize`), and so are the least sizes.
    ...fitArea({ width: Math.max(minWidth, Math.min(1080, area.width - FRAME)), height: Math.max(minHeight, Math.min(760, area.height - FRAME)),
      minWidth, minHeight }, { width: area.width - FRAME, height: area.height - FRAME }),
    useContentSize: true, title: i18n.t('appMain:onboarding.title'), resizable: true, maximizable: false, fullscreenable: false,
    minimizable: true, closable: true, show: false,
    ...pageWindowOptions(platform),
  };
}

export interface OnboardingWindowOptions {
  /** config.json, whose `onboarding_done` says the guide was finished. */
  configPath: string;
  /** Makes a hidden window with `options` and the bridge's preload. */
  makeWindow(options: BrowserWindowConstructorOptions): BrowserWindow;
  /** false when the web UI is not built. */
  served(): boolean;
  /** The work area of the display the guide opens on. */
  workArea(): { width: number; height: number };
  /** A new guide from step 1: the onboarding surface's ops; null when config.json did not load. */
  ops(): ReadonlyMap<string, Handler<PageSession>> | null;
  /** Gives the window's page its bridge. */
  register(contents: WebContents, page: PageSession, ops: ReadonlyMap<string, Handler<PageSession>>): void;
  unregister(id: number): void;
  /** Opens the main window at hash route `route`. */
  openMain(route: string): void;
  /** false on a test instance, whose windows must not take the focus from the user's app. */
  activate: boolean;
  /** The main window's page guards. */
  guard: WebGuardPorts;
  log(line: string): void;
}

export interface OnboardingWindow {
  /** Config.json has no `"onboarding_done": true`. */
  firstRun(): boolean;
  /** At launch on a first run, or from 设置 › 关于; an open guide, minimized too, only comes to the front. */
  begin(): void;
  /** Closes the guide and opens the main window at `destination`'s route, when it has one. */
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
      // Subscriptions end with the document that made them.
      contents.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument) page.end(); });
      contents.on('render-process-gone', () => page.end());
      contents.on('before-input-event', (e, input) => {
        if (!closeShortcut(platform, input)) return;
        e.preventDefault();
        w.close();
      });
      // The window keeps its own title; the page's <title> does not replace it.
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
