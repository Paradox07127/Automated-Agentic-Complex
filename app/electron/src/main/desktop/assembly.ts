// The desktop panels this shell has (the bubble `#/bubble`, her hover buttons `#/dock`, the wheel `#/cmd`, the console
// `#/console` and the status chip `#/chip`): the card source, each panel's `stack` bridge ops, `desktop.onState`, `desktop.onPresence`,
// `desktop.action` and `desktop.say`, the keyboard (`window.releaseKey`), the 快速输入 hot key, the hover buttons'
// dead zone, the mouse downs that close the wheel and the console (`syncClickMonitors`), and the follower that moves the
// panels after her.
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { type BrowserWindow, globalShortcut, Notification, type Rectangle, type WebContents } from 'electron';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure, type Handler } from '../../common/bridge.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { desktopAction, type DesktopActionPorts } from '../../common/desktop-action.ts';
import { placementBox } from '../../common/desktop-anchor.ts';
import { type DesktopCommand, DesktopFollow } from '../../common/desktop-follow.ts';
import { DOCK_IDLE, dockOpen, type DockState, dockStep, ENTER_GROW, KEEP_GROW } from '../../common/desktop-hover.ts';
import { GlobalHotkeys, HOTKEY_IDS } from '../../common/desktop-hotkey.ts';
import { current } from '../../common/settings.ts';
import { type Bust, CHEST, type CmdMode, type PanelKind } from '../../common/desktop-layout.ts';
import { parseSay, say } from '../../common/desktop-say.ts';
import type { LookTarget } from '../../common/screen-context.ts';
import { parseJson } from '../../common/json.ts';
import { unreadItem } from '../../common/menus.ts';
import type { Cancel, EventSource, PageSession, StreamEvent } from '../../common/page.ts';
import { boxContains } from '../../common/c3.ts';
import { asObject, finiteNumber } from '../../../../../protocol/ui-bridge/values.mts';
import type { AvatarPlacement, Point, Rect, ScreenInfo } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { StackSource, type StackSourceOptions } from '../../common/stack-source.ts';
import type { TurnMarks } from '../../common/turn-marks.ts';
import { configStore } from '../config-store.ts';
import { supportDirOf } from '../config.ts';
import { subscriptionId } from '../ops/events.ts';
import type { WebGuardPorts } from '../web-guard.ts';
import { OffsetFile } from './offsets.ts';
import { MAX_REGIONS, parseRegions } from '../interactive-overlay.ts';
import { shellPlatform } from '../platform/index.ts';
import { placementScale } from '../platform/screens.ts';
import type { PanelGroup } from './group.ts';
import { DesktopPanel, type Region } from './panel.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

export interface DesktopOptions {
  /** The shell's config.json; desktop-offsets.json goes in its support dir. */
  configPath: string;
  /** The shell's arguments: `--no-attention` and `--open-desktop-command`. */
  argv: readonly string[];
  /** A panel window at `kind`'s overlay level (platform OVERLAY_LEVELS). */
  makeWindow(kind: PanelKind): BrowserWindow;
  /** The SHARED panels' windows, one page process for them. */
  group: Pick<PanelGroup, 'request' | 'opens'>;
  /** The page URL for a hash route. */
  url(route: string): string;
  toDip(r: Rect): Rectangle;
  /** The same array until the displays change. */
  screens(): ScreenInfo[];
  /** The pointer in DIPs, and in the placement space. */
  cursorDip(): { x: number; y: number };
  mouse(): { x: number; y: number };
  /** HostLink.clickThroughAll: the panels click through as she does. */
  clickThroughAll(): boolean;
  register(contents: WebContents, page: PageSession, ops: ReadonlyMap<string, Handler<PageSession>>): void;
  unregister(id: number): void;
  /** The stack surface's ops every panel has (agentd, feed, avatar, …). */
  baseOps: ReadonlyMap<string, Handler<PageSession>>;
  request: AgentdApi['text'];
  /** The window 附上当前窗口 sends with a line. */
  lookTarget(): Promise<LookTarget>;
  /** Gets the lines agentd took from `desktop.say`. */
  marks?: TurnMarks;
  /** The system notifications of agentd's cards. */
  notifier: NonNullable<StackSourceOptions['notifier']>;
  /** agentd's `/feed`, for its `stack` and her `line`s. */
  feed: EventSource | null;
  /** `listener` hears each mouse press of the user's, anywhere, until the returned function is called. */
  mouseDowns(listener: () => void): () => void;
  /** Her body sample on the follower's clock (AvatarPlacer.anchorSample). */
  sample(): { now: number; body: Rect | null; bodyAt: number | null; visual: Rect | null; head?: Rect | null; placement: AvatarPlacement | null;
    dragging: boolean };
  avatarHidden(): boolean;
  /** The front app is fullscreen in the attention sampler's last sample. */
  frontFullscreen(): boolean;
  /** The windows she is drawn behind, in the placement space; the bubble and chip go behind them with her. */
  covers(): Rect[];
  reserved(): Rect[];
  /** The bust framing her last pipeline report has in effect; null, her full figure. */
  bust(): Bust | null;
  /** Her character and appearance. */
  figure(): string | null;
  /** The pointer on her now: `present`, she is linked, shows, has a body and does not click through; `hovered`,
   *  `avatarHovered`; `within(grow)`, the same with her capsules grown by `grow` (without it `hovered` stands in for both
   *  margins); `hints`, config.json `desktop_hover_hints` is not false. */
  hover(): { present: boolean; hovered: boolean; hints: boolean; within?(grow: number): boolean };
  /** `desktop.onState`'s value now; the assembly adds its `dock`. */
  state(): Record<string, unknown>;
  /** The command layer's two, 复位浮窗, the sessions page, 去处理 and 未读 are the assembly's own. */
  actions: Omit<DesktopActionPorts, 'quickInput' | 'resetBoxes' | 'openStack' | 'openUnread'>;
  /** HostLink.sendPresent; false when it did not go out. */
  present(token: string, side: 'left' | 'right', phase: 'open' | 'close'): boolean;
  playSound(): void;
  openMain(route: string): void;
  /** The pages' navigation, edit menu and error log guards. */
  guard: WebGuardPorts;
  /** agentd's 未读 as its feed last carried it (menus.ts Inbox). */
  unread(): { count: number; text: string } | null;
  /** Her hover buttons or 快速输入 opened or closed (`holdsWalks`). */
  dockChanged(): void;
  /** Her wheel opens: what it shows of agentd's state is read again. */
  ringOpened(): void;
  /** System screen is locked or asleep. */
  systemPaused(): boolean;
  log(line: string): void;
}

const TICK_MS = 1000 / 30;
const PRESENCE_MS = 10_000;
/** The web keeps its last presence through a short failure, and marks it offline once failures last this long. */
const PRESENCE_OFFLINE_MS = 3000;
/** A test run opens the command layer in this mode, or the console without a menu bar button, the given seconds (default 1)
 *  after its page is up, standing in for the hot key, the menus and the menu bar button. */
const TEST_COMMAND = /^--open-desktop-command=(ring|input|console)(?:@(\d+))?$/;
/** The panels' user offsets, in the support dir. */
const OFFSETS_FILE = 'desktop-offsets.json';
/** Her box shorter than this (points) keeps only the buttons' keys. */
const COMPACT_HEIGHT = 200;
/** The panels that share one page process (group.ts) and keep their hidden windows while she is on the desktop. */
const SHARED = new Set<PanelKind>(['bubble', 'chip', 'dock']);
const GESTURE_MS = 1_500;

/** `desktop.onState`'s `dock`: her hover buttons are open, the side of her they are on (`split`: a column each side, at the
 *  panel's two ends), keys only. */
export interface DockView { open: boolean; talking?: boolean; side: 'left' | 'right' | 'above' | 'split'; compact: boolean }

export class DesktopAssembly {
  readonly source: StackSource;
  private readonly o: DesktopOptions;
  private readonly state = new PushSource('state');
  private readonly presence = new PushSource('presence', { volatile: ['sampled_at'] });
  private readonly command = new PushSource('command', { replay: false });
  /** The console page's `desktop.onCommand`; the other pages' commands never reach it, nor its theirs. */
  private readonly consoleCommand = new PushSource('command', { replay: false });
  /** `command` for the command panel's page, which also gets the open layer's open: the first open loads the page, and goes
   *  out before the page listens. */
  private readonly cmdCommands: EventSource = {
    subscribe: (onEvent) => {
      const cancel = this.command.subscribe(onEvent);
      const open = this.follow.openCommand;
      if (open) onEvent({ event: 'command', id: null, data: JSON.stringify(open) });
      return cancel;
    },
  };
  /** The commands that woke the hidden bubble; each `desktop.onCommand` of the first page to subscribe after hears them. */
  private bubbleStartup: DesktopCommand[] = [];
  /** That page: a page of another document drops them. */
  private bubbleStartupPage: { page: PageSession; generation: number } | null = null;
  /** `command` for the bubble's page `page`, which also gets the commands that woke it. */
  private bubbleCommands(page: PageSession): EventSource {
    return {
      subscribe: (onEvent) => {
        const cancel = this.command.subscribe(onEvent);
        const taker = this.bubbleStartupPage ??= { page, generation: page.generation };
        if (taker.page !== page || taker.generation !== page.generation) this.bubbleStartup = [];
        if (this.bubbleStartup.length > 0) {
          for (const command of this.bubbleStartup) onEvent({ event: 'command', id: null, data: JSON.stringify(command) });
        } else if (this.follow.quickInputOpen) onEvent({ event: 'command', id: null, data: '{"kind":"open","mode":"input"}' });
        return cancel;
      },
    };
  }
  private readonly consoleCommands: EventSource = {
    subscribe: (onEvent) => {
      const cancel = this.consoleCommand.subscribe(onEvent);
      if (this.follow.consoleOpen) onEvent({ event: 'command', id: null, data: '{"kind":"openConsole"}' });
      return cancel;
    },
  };
  private readonly openingFeed: Partial<Record<'bubble' | 'chip', StreamEvent[]>> = {};
  private presenceInFlight = false;
  private presenceDirty = false;
  private readonly panels: Record<PanelKind, DesktopPanel>;
  private readonly follow: DesktopFollow;
  private timer: ReturnType<typeof setInterval> | null = null;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  /** Each display's placement units per point, for the `screens` array they were measured with. */
  private units: { screens: ScreenInfo[]; unit: Map<ScreenInfo, number> } | null = null;
  /** Between start and stop. */
  private started = false;
  /** `desktop.onState`'s `showHoverHints`; true until a state push turns it off. */
  private hoverHints = true;
  private dock: DockState = DOCK_IDLE;
  /** 说话 records from the hover buttons: they stay. */
  private talking = false;
  /** The `dock` last sent. */
  private dockSent = '';
  /** The hover buttons' side at their last placement: they reopen there before the follower places them again. */
  private dockSide: DockView['side'] = 'right';
  /** `holdsWalks` as `dockChanged` last heard it. */
  private dockHeard = false;
  /** The 通讯窗 fact agentd last got: open and on which side of her; null before the first open settles a side. */
  private commSent: { open: boolean; side: 'left' | 'right' } | null = null;
  /** She walks. */
  private moving = false;
  /** The held right press that opened the wheel, since when (ms); null when a click or the hot key opened it. */
  private ringPress: number | null = null;
  private failingSince: number | null = null;
  private readonly hotkey: GlobalHotkeys;
  /** `--no-attention` (test and host runs) registers no hot key, so none is taken from the user. */
  private readonly hotkeyOn: boolean;
  /** The stack's cards at the last push. */
  private stackCards = 0;
  private testCommand: { mode: CmdMode | 'console'; after: number } | null;
  /** The menu bar button the console last opened under (placement space). */
  private statusItem: Rect | null = null;
  private unlisten: Cancel[] = [];
  private stopOutsideClicks: Cancel | null = null;
  private presenceWanted = false;
  /** The id of the presence thought the bubble was last woken for. */
  private wokenThought: unknown = null;
  /** `showPresence` at the last `pushState`; null before the first. */
  private presenceShown: boolean | null = null;
  /** The pushed cards not put away at the last push. */
  private openCards = new Set<string>();
  /** Each panel's page. */
  private readonly pagePanels = new WeakMap<PageSession, DesktopPanel>();

  constructor(options: DesktopOptions) {
    this.o = options;
    this.source = new StackSource({ request: options.request, avatarHidden: options.avatarHidden,
      frontFullscreen: options.frontFullscreen, playSound: options.playSound, notifier: options.notifier });
    const panel = (kind: PanelKind, route: string) => {
      const url = options.url(route), shared = SHARED.has(kind);
      const p: DesktopPanel = new DesktopPanel({
        kind, route, url, toDip: options.toDip,
        makeWindow: shared ? (take) => options.group.request(kind, url, take) : (take) => {
          take(options.makeWindow(kind), false);
          return () => {};
        },
        ...(shared && { group: options.group, keep: () => !options.avatarHidden() }),
        cursor: options.cursorDip, mouse: options.mouse, register: (contents, page) => {
          this.pagePanels.set(page, p);
          options.register(contents, page, this.ops(p));
        },
        unregister: options.unregister, guard: options.guard, log: options.log, passAll: options.clickThroughAll,
        ...((kind === 'bubble' || kind === 'chip') && { covers: options.covers }),
      });
      p.onVisibility = () => this.kick();
      p.onUserMoved = (frame) => this.follow.userMoved(kind, frame);
      p.onResetOffset = () => {
        this.follow.resetOffset(kind);
        this.kick();
      };
      return p;
    };
    this.panels = { bubble: panel('bubble', '/bubble'), dock: panel('dock', '/dock'), cmd: panel('cmd', '/cmd'),
      console: panel('console', '/console'), chip: panel('chip', '/chip') };
    this.follow = new DesktopFollow(this.panels, options.log, (c) => this.command.send(c), (c) => this.consoleCommand.send(c), new OffsetFile(join(supportDirOf(options.configPath, dirname(options.configPath)), OFFSETS_FILE), options.log),
      (screen) => this.scaleOf(screen));
    // Without the helper's mouse presses (no 输入监控 grant, `--no-attention`) the wheel and the console still close when
    // their panel loses the keyboard. The console keeps open while the command layer it opened has the keyboard.
    this.panels.cmd.onBlur = () => {
      if (this.follow.cmdMode !== null && this.follow.cmdMode !== 'input') this.follow.close();
      if (!this.panels.console.isKey) this.follow.closeConsole();
      this.kick();
    };
    this.panels.console.onBlur = () => {
      if (this.follow.cmdMode === null) this.closeConsole();
    };
    this.hotkey = new GlobalHotkeys({
      register: (accelerator, pressed) => globalShortcut.register(accelerator, pressed),
      unregister: (accelerator) => globalShortcut.unregister(accelerator),
      log: options.log,
      notify: (title, body) => new Notification({ title, body }).show(),
      platform: shellPlatform(),
    });
    this.hotkeyOn = !options.argv.includes('--no-attention');
    const arg = options.argv.map((a) => TEST_COMMAND.exec(a)).find((m) => m !== null);
    this.testCommand = arg ? { mode: arg[1] as CmdMode | 'console', after: Number(arg[2] ?? 1) } : null;
    this.follow.onPresent = (token, side, open) => options.present(token, side, open ? 'open' : 'close');
    this.source.onPush = (ids) => this.pushed(ids);
  }


  /** The console is open in its own panel. */
  get consoleOpen(): boolean { return this.follow.consoleOpen; }

  /** Already placed cards to keep clear of the collaboration panel when it opens. */
  visibleCards(): Rect[] {
    return (['chip', 'bubble', 'dock'] as const).flatMap(kind => {
      const box = this.panels[kind].isShown && this.follow.placedCard(kind);
      return box ? [box.card] : [];
    });
  }

  get dockShown(): boolean { return dockOpen(this.dock); }

  endDockTalk() {
    if (!this.talking) return;
    this.talking = false;
    this.pushState();
  }

  /** Her hover buttons or 快速输入 are open: she does not walk off on her own (`hold_free_walks`). */
  get holdsWalks(): boolean { return this.dockShown || this.follow.quickInputOpen; }

  /** `desktop.onState`'s source, for a page outside the panels to watch. */
  get stateSource(): EventSource { return this.state; }

  /** 快速输入 is open in the bubble. */
  get quickInputOpen(): boolean { return this.follow.quickInputOpen; }

  /** The command layer's mode; null while it is closed. */
  get cmdMode(): CmdMode | null { return this.follow.cmdMode; }

  /** `hotkey_quick_input`'s name when it did not register; null otherwise. */
  get quickInputFailed(): string | null { return this.hotkey.failed.get(HOTKEY_IDS.quickInput) ?? null; }

  /** Panel windows start when their model has something to show. */
  start(): void {
    if (this.testCommand) {
      const { after, mode } = this.testCommand;
      setTimeout(() => {
        if (!this.started) return;
        if (mode === 'input') this.openQuickInput();
        else if (mode === 'console') this.openConsole(null);
        else this.open(mode);
      }, after * 1000);
      this.testCommand = null;
    }
    if (this.hotkeyOn) this.hotkey.register(quickInputHotkey(this.o.configPath, this.o.log), HOTKEY_IDS.quickInput, () => this.openQuickInput());
    this.started = true;
    this.syncPresenceDemand();
    this.syncClock();
    if (this.unlisten.length > 0) return;
    if (this.o.feed) {
      this.unlisten.push(this.o.feed.subscribe((e) => {
        if (e.event === 'line' || e.event === 'turn_accepted') this.wakeForLine(e);
        else if (e.event === 'conversation' || e.event === 'agent_run') this.keepForOpening(e);
        else if (e.event === 'presence') void this.pollPresence();
        else if (e.event === 'reset' || e.event === 'gap') {
          delete this.openingFeed.bubble;
          delete this.openingFeed.chip;
        }
      }, () => { void this.pollPresence(); }));
    }
  }

  /** `hotkey_quick_input` registers its new name; the hot keys in
   *  `desktop.onState` go out again. */
  hotkeySaved(key: string, name: string): void {
    if (key === 'hotkey_quick_input' && this.hotkeyOn) this.hotkey.update(name, HOTKEY_IDS.quickInput);
    this.pushState();
  }

  /** `desktop.onState` goes out now, not at the next presence poll; `dock` is the view already built for her body now. */
  pushState(dock = this.dockView(this.o.sample().body)): void {
    this.dockSent = JSON.stringify(dock);
    const state = this.o.state(), presenceShown = state.showPresence !== false;
    this.hoverHints = state.showHoverHints !== false;
    this.syncClock();
    this.syncPresenceDemand();
    // 状态图标 turned off closes the status column; turned on, it comes back while she shows.
    if (!presenceShown && this.panels.chip.loaded) {
      this.panels.chip.stop();
      delete this.openingFeed.chip;
    } else if (presenceShown && this.presenceShown === false && this.started && !this.o.avatarHidden()) this.startPanel('chip');
    this.presenceShown = presenceShown;
    if (this.started) this.wakeForReminder();
    this.state.send({ ...state, dock, unread: this.o.unread() });
  }

  /** agentd's inbox changed: 未读 goes out in `desktop.onState`, and starts the status chip. */
  inboxChanged(): void {
    if (this.o.unread() !== null && this.chipWanted()) this.startPanel('chip');
    this.pushState();
  }

  /** A short line in the bubble, such as why a click on her asked nothing. */
  notice(text: string): void {
    this.wakeBubble([{ kind: 'notice', text }]);
    this.command.send({ kind: 'notice', text });
  }

  /** Her `motion.stroke`. */
  stroke(token: string): void {
    this.follow.stroke(token);
    this.kick();
  }

  /** 去处理: the stack expands and leaves 历史 for the cards. */
  bringToFront(): void {
    this.wakeBubble([{ kind: 'expandStack' }]);
    this.command.send({ kind: 'expandStack' });
    this.source.focusNow();
    this.kick();
  }

  /** Whether the user clicked a region of `page`'s panel or pressed Enter or Space on its cards within `GESTURE_MS`: a
   *  workspace_write decision from it needs no native confirm. False for a page no panel shows. */
  gestured(page: PageSession, now = Date.now()): boolean {
    const p = this.pagePanels.get(page);
    return !!p && [p.lastRegionClick, p.lastKeyActivation].some((t) => t !== null && now - t >= 0 && now - t <= GESTURE_MS);
  }

  /** The screen locked or unlocked, or the Mac or its display slept or woke: the panels' clock follows. */
  systemPausedChanged(): void {
    this.syncClock();
  }

  agentd(running: boolean): void {
    if (running) this.source.start(this.o.feed);
    else this.source.stop();
  }

  stop(): void {
    this.started = this.presenceWanted = false;
    this.stopOutsideClicks?.();
    this.stopOutsideClicks = null;
    if (this.timer) clearInterval(this.timer);
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.timer = this.presenceTimer = null;
    for (const cancel of this.unlisten) cancel();
    this.unlisten = [];
    this.hotkey.stop();
    this.source.stop();
    for (const p of Object.values(this.panels)) p.stop();
    delete this.openingFeed.bubble;
    delete this.openingFeed.chip;
  }

  /** 复位浮窗: every panel back to its default offset. */
  resetOffsets(): void {
    this.follow.resetOffsets();
    this.kick();
  }

  /** Opens the command layer, the wheel centred on her chest (on the pointer without her). A layer the page closed itself left
   *  its last open command standing, so a close goes first and the page starts the mode afresh; `first` goes out just before
   *  the open. */
  open(mode: CmdMode, prefill?: string, first?: DesktopCommand): void {
    const body = this.o.sample().body;
    this.openAt(mode, body ? { x: body.x + body.w / 2, y: body.y + CHEST * body.h } : this.o.mouse(), false, prefill, first);
  }

  /** The right button on her at `at` (placement space): the wheel opens with its centre there; `held`, the button is still
   *  down and ringPointer follows it. */
  openWheel(at: Point, held = false): void {
    this.closeConsole();
    this.openAt('ring', at, true);
    this.ringPress = held ? performance.now() : null;
  }

  /** The held right button at `at` (placement space), for the wheel it opened; the wheel picks or stays on `up`. */
  ringPointer(phase: 'move' | 'up', at: Point): void {
    const since = this.ringPress;
    if (since === null) return;
    if (phase === 'up') this.ringPress = null;
    const p = this.follow.cmdMode === 'ring' ? this.panels.cmd.pagePoint(at) : null;
    if (!p) return;
    this.command.send(phase === 'up' ? { kind: 'ringPointer', phase, ...p, ms: Math.round(performance.now() - since) } : { kind: 'ringPointer', phase, ...p });
  }

  /** She started or stopped walking; the hover buttons wait while she walks. */
  setMoving(on: boolean): void {
    this.moving = on;
    this.hoverTick();
  }

  private openAt(mode: CmdMode, centre: Point, at: boolean, prefill?: string, first?: DesktopCommand): void {
    this.panels.cmd.start();
    if (this.follow.cmdMode === null) this.command.send({ kind: 'close' });
    this.ringPress = null;
    if (first) this.command.send(first);
    // The wheel gets her screen first, which `desktop.onState` does not follow as she walks.
    if (mode === 'ring') {
      this.pushState();
      this.o.ringOpened();
    }
    this.follow.open(mode, prefill, mode === 'ring' ? { centre, screens: this.o.screens(), at } : undefined);
    this.hoverTick();
    this.kick();
  }

  close(): void {
    this.follow.close();
    this.kick();
  }

  /** Opens the console under the menu bar button `statusItem` (placement space), leaving the command layer as it is; a close
   *  goes first for a console its page closed itself. */
  openConsole(statusItem: Rect | null): void {
    this.panels.console.start();
    if (!this.follow.consoleOpen) this.consoleCommand.send({ kind: 'close' });
    this.statusItem = statusItem;
    this.follow.openConsole(statusItem);
    this.kick();
  }

  closeConsole(): void {
    this.follow.closeConsole();
    this.kick();
  }

  /** Opens 快速输入 in the bubble, closing the command layer and the console; `first` goes out just before the open. */
  openQuickInput(first?: DesktopCommand, prefill?: string): void {
    this.wakeBubble([...(first ? [first] : []), { kind: 'open', mode: 'input', ...(prefill === undefined ? {} : { prefill }) }]);
    this.follow.openQuickInput(prefill, first);
    this.heardWalks();
    this.kick();
  }

  /** The bubble page put 快速输入 away (`window.releaseKey`). */
  closeQuickInput(): void {
    this.bubbleStartup = [];
    this.follow.closeQuickInput();
    this.heardWalks();
    this.kick();
  }

  /** POST /context/panel once the 通讯窗 opens on a side of her, settles on another, or closes; agentd decides what she
   *  does about it. */
  private reportComm(): void {
    const open = this.follow.quickInputOpen, side = open ? this.follow.sideOf('bubble') : this.commSent?.side;
    if (!side || (this.commSent ? this.commSent.open === open && this.commSent.side === side : !open)) return;
    this.commSent = { open, side };
    const fact = { panel: 'comm', open, side };
    void this.o.request('POST', '/context/panel', fact).then(
      (r) => { if (r.status !== 204) this.o.log(`desk: panel post status=${r.status}`); },
      () => this.o.log('desk: panel post failed'));
  }

  /** `dockChanged` hears each change of `holdsWalks`. */
  private heardWalks(): void {
    if (this.holdsWalks === this.dockHeard) return;
    this.dockHeard = this.holdsWalks;
    this.o.dockChanged();
  }

  /** A press at the pointer closes the open console and the open wheel it is outside of.
   *  With the console open a press on the menu bar button is left to the button's click (`trayClick`), which closes it. */
  private mouseDown(): void {
    if (!this.follow.closesOnOutsideClick) return;
    const at = this.o.mouse(), s = this.statusItem;
    if (this.follow.consoleOpen && s && at.x >= s.x && at.x < s.x + s.w && at.y >= s.y && at.y < s.y + s.h) return;
    if (this.follow.consoleOpen && !this.panels.console.contains(at)) this.follow.closeConsole();
    const mode = this.follow.cmdMode;
    if (mode !== null && mode !== 'input' && !this.panels.cmd.contains(at)) this.follow.close();
    this.kick();
  }

  /** A hidden bubble that gets an approval shows its card with her snap; once none waits the snap ends. */
  private pushed(ids: string[]): void {
    this.stackCards = ids.length;
    // A push comes at each change of any card: only a card that was not up at the last one wakes a reaped bubble.
    const away = new Set(this.source.snapshot().cards.filter((c) => c.collapsed === true).map((c) => c.id));
    const open = ids.filter((id) => !away.has(id));
    if (open.some((id) => !this.openCards.has(id))) this.wakeBubble();
    this.openCards = new Set(open);
    this.wakeForReminder();
    const presenting = ids.some((id) => this.source.presents(id));
    if (presenting && !this.panels.bubble.isShown) this.follow.present('bubble', randomUUID());
    else if (!presenting) this.follow.dismissPresent('bubble');
  }

  private wakeBubble(commands: DesktopCommand[] = []): void {
    if (!this.panels.bubble.loaded) this.bubbleStartup = [];
    if (commands.length > 0 && !this.panels.bubble.isShown) {
      this.bubbleStartup = commands;
      this.bubbleStartupPage = null;
    }
    if (!this.panels.bubble.loaded) this.startPanel('bubble');
    this.syncPresenceDemand();
  }

  /** Starts the bubble or the chip; one not loaded yet keeps the feed until its page subscribes. */
  private startPanel(kind: 'bubble' | 'chip'): void {
    if (!this.panels[kind].loaded) this.openingFeed[kind] = [];
    this.panels[kind].start();
  }

  /** A due or missed reminder is only a card: the bubble loads to draw it, once she shows. */
  private wakeForReminder(): void {
    if (!this.panels.bubble.loaded && !this.o.avatarHidden() && this.source.snapshot().cards.some((c) => c.variant === 'reminder' && c.collapsed !== true)) this.wakeBubble();
  }

  private wakeForLine(event: StreamEvent): void {
    for (const kind of ['bubble', 'chip'] as const) {
      if (kind === 'chip' && !this.chipWanted()) continue;
      if (!this.panels[kind].loaded) {
        if (kind === 'bubble') this.wakeBubble();
        else this.startPanel(kind);
      }
      const queued = this.openingFeed[kind];
      if (!queued) continue;
      queued.push(event);
      if (queued.length > 64) queued.shift();
    }
  }

  /** A page still loading gets `event` when it subscribes, without waking one; a deleted conversation's lines kept for it go. */
  private keepForOpening(event: StreamEvent): void {
    const data = event.event === 'conversation' ? asObject(parseJson(event.data)) : null;
    const deleted = data?.action === 'deleted' && typeof data.conversation_id === 'string' ? data.conversation_id : null;
    for (const kind of ['bubble', 'chip'] as const) {
      const queued = this.openingFeed[kind]?.filter((e) => deleted === null || asObject(parseJson(e.data))?.conversation_id !== deleted);
      if (!queued) continue;
      queued.push(event);
      this.openingFeed[kind] = queued.slice(-64);
    }
  }

  private wantsHover(): boolean {
    if (!this.started || this.o.systemPaused()) return false;
    if (dockOpen(this.dock)) return true;
    if (this.o.avatarHidden() || this.o.clickThroughAll() || this.moving || this.follow.cmdMode === 'ring' || !this.hoverHints) return false;
    return true;
  }

  private wantsFollow(): boolean {
    return !this.o.systemPaused() && this.follow.wantsTicks;
  }

  /** One shared 30 Hz clock for both hover buttons and visible panels; stops when idle, hidden, or paused. */
  private syncClock(): void {
    const hover = this.wantsHover();
    if (!hover && !dockOpen(this.dock) && this.dock.phase !== 'idle') this.dock = DOCK_IDLE;
    const want = hover || this.wantsFollow();
    if (want && this.timer === null) this.timer = setInterval(() => this.onTick(), TICK_MS);
    else if (!want && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private onTick(): void {
    if (this.o.systemPaused()) {
      this.syncClock();
      return;
    }
    let sampleCache: ReturnType<DesktopOptions['sample']> | null = null;
    let mouseCache: { x: number; y: number } | null = null;
    const shared = {
      sample: () => (sampleCache ??= this.o.sample()),
      mouse: () => (mouseCache ??= this.o.mouse()),
    };
    let followed = false;
    if (this.wantsHover()) {
      const was = dockOpen(this.dock);
      this.hoverTick(shared);
      if (dockOpen(this.dock) !== was) followed = true;
    }
    if (!followed && this.wantsFollow()) this.followTick(shared);
    this.syncClock();
  }

  /** One step of the hover buttons' dead zone at the pointer; `desktop.onState` goes out when `dock` changed. */
  private hoverTick(shared?: { sample(): ReturnType<DesktopOptions['sample']>; mouse(): { x: number; y: number } }): void {
    if (this.o.systemPaused() || (this.o.avatarHidden() && !dockOpen(this.dock))) {
      this.syncClock();
      return;
    }
    const h = this.o.hover(), s = shared ? shared.sample() : this.o.sample(), placed = this.follow.placedCard('dock');
    const p = shared ? shared.mouse() : this.o.mouse(), unit = this.unitAt(p);
    const within = (grow: number) => (h.within ? h.within(grow * unit) : h.hovered);
    const blocked = !h.present || !h.hints || this.o.clickThroughAll() || s.dragging || this.moving || this.follow.cmdMode === 'ring';
    const was = dockOpen(this.dock);
    this.dock = dockStep(this.dock, { p, enter: within(ENTER_GROW), keep: within(KEEP_GROW), body: s.body,
      dock: placed?.card ?? null, blocked, held: this.talking, unit }, performance.now() / 1000);
    if (!was && dockOpen(this.dock)) this.panels.dock.start();
    const view = this.dockView(s.body);
    if (JSON.stringify(view) !== this.dockSent) this.pushState(view);
    this.heardWalks();
    if (dockOpen(this.dock) !== was) this.kick(shared);
    else this.syncClock();
  }

  private dockView(body: Rect | null): DockView {
    const side = this.follow.placedCard('dock')?.side;
    if (side) this.dockSide = side === 'left' || side === 'above' || side === 'split' ? side : 'right';
    return { open: dockOpen(this.dock), ...(this.talking && { talking: true }), side: this.dockSide,
      compact: !!body && body.h < COMPACT_HEIGHT * this.unitAt({ x: body.x + body.w / 2, y: body.y }) };
  }

  /** Placement units per point on the display under `p`, else on the main one. */
  private unitAt(p: Point): number {
    const screens = this.o.screens(), on = screens.find((s) => boxContains(s.frame, p)) ?? screens[0];
    return on ? this.scaleOf(on) : 1;
  }

  /** Placement units per point on display `s`. `toDip` changes with the displays only, and so does the array `screens`
   *  returns. */
  private scaleOf(s: ScreenInfo): number {
    const screens = this.o.screens();
    if (this.units?.screens !== screens) this.units = { screens, unit: new Map() };
    let unit = this.units.unit.get(s);
    if (unit === undefined) this.units.unit.set(s, unit = placementScale(s.frame, this.o.toDip));
    return unit;
  }

  private syncPresenceDemand(): void {
    const want = this.started && (!this.o.avatarHidden() || this.follow.consoleOpen || this.follow.cmdMode !== null
      || this.follow.quickInputOpen || this.panels.bubble.isShown);
    if (want === this.presenceWanted) return;
    this.presenceWanted = want;
    if (want) void this.pollPresence();
    else this.presencePolling();
  }

  private async pollPresence(): Promise<void> {
    if (!this.presenceWanted) return;
    if (this.presenceInFlight) {
      this.presenceDirty = true;
      return;
    }
    this.presenceInFlight = true;
    try {
      const reply = await this.o.request('GET', '/desktop/presence');
      if (reply.status !== 200) throw new Error(`HTTP ${reply.status}`);
      if (!this.presenceWanted) return;
      const presence = JSON.parse(reply.body);
      this.presence.send(presence);
      this.presentPresence(presence);
      this.failingSince = null;
    } catch {
      const now = Date.now();
      this.failingSince ??= now;
      if (this.started && now - this.failingSince >= PRESENCE_OFFLINE_MS) {
        this.presence.send({ offline: true });
        if (this.chipWanted()) this.startPanel('chip');
      }
    } finally {
      this.presenceInFlight = false;
    }
    if (this.presenceDirty && this.started) {
      this.presenceDirty = false;
      void this.pollPresence();
    } else this.presencePolling();
  }

  private presentPresence(p: Record<string, unknown>): void {
    // agentd keeps the same thought for minutes, and the page shows each thought once: a reaped bubble is not loaded again for it.
    const thought = p.thought && p.proactive_speech !== false ? (p.thought as { id?: unknown }).id : null;
    if (thought != null && thought !== this.wokenThought) {
      this.wokenThought = thought;
      this.wakeBubble();
    }
    // The status column always holds her face: a reaped chip comes back with the next presence.
    if (!this.panels.chip.loaded && this.chipWanted()) this.startPanel('chip');
  }

  /** The status column runs while she shows and 状态图标 (`desktop.onState`'s `showPresence`) is on. */
  private chipWanted(): boolean {
    return !this.o.avatarHidden() && this.o.state().showPresence !== false;
  }

  /** The presence poll timer runs, between start and stop, only while there is no feed or the feed is failing. */
  private presencePolling(): void {
    const want = this.presenceWanted && (!this.o.feed || this.failingSince !== null);
    if (want && !this.presenceTimer) {
      this.presenceTimer = setInterval(() => {
        if (!this.o.systemPaused()) void this.pollPresence();
      }, PRESENCE_MS);
    } else if (!want && this.presenceTimer) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
  }

  /** One tick now, and the shared 30 Hz clock running while a panel or hover needs it. */
  private kick(shared?: { sample(): ReturnType<DesktopOptions['sample']>; mouse(): { x: number; y: number } }): void {
    this.followTick(shared);
    this.syncPresenceDemand();
    if (this.started && this.follow.closesOnOutsideClick) this.stopOutsideClicks ??= this.o.mouseDowns(() => this.mouseDown());
    else if (this.stopOutsideClicks) {
      this.stopOutsideClicks();
      this.stopOutsideClicks = null;
    }
    this.syncClock();
  }

  /** The panels' pointer polls first, so the follower sees this tick's freeze. */
  private followTick(shared?: { sample(): ReturnType<DesktopOptions['sample']>; mouse(): { x: number; y: number } }): void {
    const panels = Object.values(this.panels);
    const cursor = panels.some((p) => p.isShown) ? this.o.cursorDip() : undefined;
    for (const p of panels) p.tick(cursor);
    this.follow.bust = this.o.bust();
    this.follow.reserve(this.o.reserved());
    const s = shared ? shared.sample() : this.o.sample();
    this.follow.tick({
      body: s.body, bodyAt: s.bodyAt, hidden: this.o.avatarHidden(), frontFullscreen: this.o.frontFullscreen(), dragging: s.dragging, now: s.now,
      // Her render is 540 × 780 points at scale 1.
      screens: this.o.screens(), placement: s.placement && placementBox(s.placement.x, s.placement.y, s.placement.scale * this.unitAt(s.placement)),
      figure: this.o.figure(), visual: s.visual, head: s.head ?? null,
    }, shared ? shared.mouse() : this.o.mouse());
    this.reportComm();
  }

  /** One panel's `stack` and `desktop` ops over its own window, besides `baseOps`. */
  private ops(p: DesktopPanel): ReadonlyMap<string, Handler<PageSession>> {
    const watch = (op: string, source: EventSource): Handler<PageSession> => ([id], page) => {
      page.subscribe(page.generation, op, subscriptionId(id), source);
      p.markAlive(op);
      return null;
    };
    const kind = (Object.keys(this.panels) as PanelKind[]).find((k) => this.panels[k] === p);
    const talk = this.o.actions.talk;
    const action = desktopAction<PageSession>({
      ...this.o.actions,
      quickInput: (scope) => this.openQuickInput(scope ? { kind: 'scope', ...scope } : undefined),
      resetBoxes: () => this.resetOffsets(),
      openStack: () => (this.stackCards === 0 ? this.notice(i18n.t('appMain:desktop.nothingPending')) : this.bringToFront()),
      openUnread: () => {
        void this.o.request('POST', '/desktop/inbox/unread/open').then((reply) => {
          const item = reply.status === 200 ? unreadItem(asObject(parseJson(reply.body))?.item) : null;
          if (!item) return;
          this.wakeBubble([{ kind: 'reopen', item }]);
          this.command.send({ kind: 'reopen', item });
        }, (e) => this.o.log(`desk: unread not opened: ${errorText(e)}`));
      },
      ...(talk && { talk: (phase: 'start' | 'stop', page: unknown) => {
        this.talking = phase === 'start';
        this.pushState();
        talk(phase, page);
      } }),
    });
    const cardId = (id: unknown): string => {
      if (typeof id !== 'string' || id === '' || new TextEncoder().encode(id).length > 256) throw new BridgeFailure('invalid_args', 'card id');
      return id;
    };
    const own: [string, Handler<PageSession>][] = [
      ...(this.o.feed && (kind === 'bubble' || kind === 'chip') ? [['feed.subscribe', ([id], page) => {
        const feed = this.o.feed!;
        const source: EventSource = {
          subscribe: (onEvent, onReload) => {
            for (const event of this.openingFeed[kind] ?? []) onEvent(event);
            delete this.openingFeed[kind];
            return feed.subscribe(onEvent, onReload);
          },
        };
        page.subscribe(page.generation, 'feed', subscriptionId(id), source);
        return null;
      }] as [string, Handler<PageSession>]] : []),
      ['window.onAnchor', watch('window.onAnchor', p.anchor)],
      ['window.onVisibility', watch('window.onVisibility', p.visibility)],
      ['window.onPointer', watch('window.onPointer', p.pointer)],
      ['stack.onCards', watch('stack.onCards', this.source)],
      ['desktop.onState', watch('desktop.onState', this.state)],
      ['desktop.onPresence', watch('desktop.onPresence', this.presence)],
      ['desktop.onCommand', (args, page) => watch('desktop.onCommand', kind === 'console' ? this.consoleCommands : kind === 'cmd' ? this.cmdCommands
        : kind === 'bubble' ? this.bubbleCommands(page) : this.command)(args, page)],
      ['window.setInteractiveRegions', ([list, glass]) => {
        const regions: Region[] = parseRegions(list).map((r, i) => {
          const drag = (list as Array<Record<string, unknown>>)[i]!.drag;
          if (drag != null && typeof drag !== 'boolean') throw new BridgeFailure('invalid_args', `Region[] of up to ${MAX_REGIONS}`);
          return { ...r, drag: drag === true };
        });
        if (glass != null && !Array.isArray(glass)) throw new BridgeFailure('invalid_args', 'GlassRect[]');
        const rects: Rect[] = (glass ?? []).map((g: Record<string, unknown>) => {
          const x = finiteNumber(g?.x), y = finiteNumber(g?.y), w = finiteNumber(g?.w), h = finiteNumber(g?.h);
          if (x === null || y === null || w === null || h === null) throw new BridgeFailure('invalid_args', 'GlassRect[]');
          return { x, y, w, h };
        });
        p.setInteractiveRegions(regions, rects);
        this.kick();
        return null;
      }],
      ['window.setContentSize', ([s]) => {
        const o = s as Record<string, unknown> | null;
        const width = finiteNumber(o?.width), height = finiteNumber(o?.height);
        if (width === null || height === null || width <= 0 || height <= 0) {
          throw new BridgeFailure('invalid_args', '{width, height}, finite and positive');
        }
        p.setContentSize({ w: width, h: height });
        this.kick();
        return null;
      }],
      ['window.close', () => {
        if (kind === 'cmd') this.close();
        else if (kind === 'console') this.closeConsole();
        else p.close();
        return null;
      }],
      // The command panel's release is its layer closed, the console's the console closed, the bubble's its 快速输入 put away.
      ['window.releaseKey', () => {
        if (kind === 'cmd') this.close();
        else if (kind === 'console') this.closeConsole();
        else if (kind === 'bubble') this.closeQuickInput();
        else p.releaseKey();
        return null;
      }],
      ['desktop.say', async ([request]) => {
        const r = parseSay(request);
        if (!r.attachWindow || r.lookWindow) return say(r, this.o.request, this.o.log, this.o.marks);
        const target = await this.o.lookTarget();
        if ('why' in target) {
          this.o.log(`QUICKINPUT web say attach refused(${target.why})`);
          return { ok: false, reason: 'rejected', detail: i18n.t(`appCommon:look.why.${target.why}`) };
        }
        return say(r, this.o.request, this.o.log, this.o.marks, target.window);
      }],
      ['window.openMain', ([route]) => {
        if (typeof route !== 'string') throw new BridgeFailure('invalid_args', 'a route');
        this.o.openMain(route);
        return null;
      }],
      ['window.logInfo', ([message]) => {
        if (typeof message !== 'string') throw new BridgeFailure('invalid_args', 'a message');
        this.o.log(`ui: ${message}`);
        return null;
      }],
      ['desktop.notice', ([text]) => {
        if (typeof text !== 'string' || text.trim() === '' || [...text].length > 200) throw new BridgeFailure('invalid_args', 'a line of at most 200 characters');
        this.notice(text);
        return null;
      }],
      // A pick on the hover buttons closes them, but for 说话, which keeps them while it records.
      ['desktop.action', async (args, page) => {
        if (args[0] === 'collaborate' && args[1] !== 'focus' && args[1] !== 'stop' &&
            (kind !== 'cmd' || this.cmdMode !== 'ring' || !p.isShown)) {
          throw new BridgeFailure('invalid_args', 'a visible wheel');
        }
        const result = await action(args, page);
        if (kind === 'dock' && args[0] !== 'talk') {
          this.dock = DOCK_IDLE;
          this.hoverTick();
        }
        return result;
      }],
      // The shell's own cards; agentd's go to agentd.
      ['stack.decide', ([id, decision]) => { this.source.decide(cardId(id), decision); return null; }],
      ['stack.collapse', ([id]) => { this.source.collapse(cardId(id)); return null; }],
    ];
    return new Map([...this.o.baseOps, ...own]);
  }
}

/** config.json's `hotkey_quick_input`, read once at start; the settings table's default without one. */
function quickInputHotkey(configPath: string, log: (line: string) => void): string {
  const fallback = current({}, null, shellPlatform()).values.hotkey_quick_input as string;
  try {
    const v = configStore.readStrict(configPath).hotkey_quick_input;
    return typeof v === 'string' ? v : fallback;
  } catch (e) {
    log(`desk: quick input hotkey not read from ${configPath}, default ${fallback}: ${errorText(e)}`);
    return fallback;
  }
}

