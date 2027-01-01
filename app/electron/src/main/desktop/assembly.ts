import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Rectangle, WebContents } from 'electron';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure, type Handler } from '../../common/bridge.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { desktopAction, type DesktopActionPorts } from '../../common/desktop-action.ts';
import { type AnchorSample, placementBox } from '../../common/desktop-anchor.ts';
import { type DesktopCommand, type InputOpen, DesktopFollow } from '../../common/desktop-follow.ts';
import { DOCK_IDLE, dockOpen, type DockState, dockStep, ENTER_GROW, KEEP_GROW } from '../../common/desktop-hover.ts';
import { type Bust, CHEST, type PanelKind } from '../../common/desktop-layout.ts';
import { say } from '../../common/desktop-say.ts';
import type { LookTarget } from '../../common/screen-context.ts';
import { isKey, parseJson } from '../../common/json.ts';
import { unreadItem } from '../../common/menus.ts';
import type { Cancel, EventSource, PageSession, StreamEvent } from '../../common/page.ts';
import { boxContains } from '../../common/c3.ts';
import { unreadTopic, type PressPhase } from '../../../../../protocol/ui-bridge/desktop.mts';
import { asObject, errorText, finiteNumber } from '../../../../../protocol/ui-bridge/values.mts';
import type { Point, Rect, ScreenInfo } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { VOICE_HINT_ID } from '../../common/stack-cards.ts';
import { StackSource } from '../../common/stack-source.ts';
import { leftFromBefore } from '../attention/blacklist.ts';
import { configStore } from '../config-store.ts';
import { supportDirOf } from '../config.ts';
import { subscriptionId, watch } from '../ops/events.ts';
import type { WebGuardPorts } from '../web-guard.ts';
import { OffsetFile } from './offsets.ts';
import { finite, MAX_REGIONS, parseRegions } from '../interactive-overlay.ts';
import { placementScale } from '../platform/screens.ts';
import { HANG_MS, type PanelGroup } from './group.ts';
import { DesktopPanel, type PanelOptions, type Region } from './panel.ts';
import { slip } from '../log.ts';

export interface DesktopOptions {
  configPath: string;
  blacklistPath: string;
  argv: readonly string[];
  group: Pick<PanelGroup, 'request' | 'opens' | 'check'>;
  url(route: string): string;
  toDip(r: Rect): Rectangle;
  screens(): ScreenInfo[];
  cursorDip(): { x: number; y: number };
  mouse(): Point;
  trayBounds(): Rect | null;
  clickThroughAll(): boolean;
  /** The user hid the whole app (macOS). */
  appHidden(): boolean;
  /** `HostLink.performing`: nothing of hers but the dance shows. */
  performing(): boolean;
  register(contents: WebContents, page: PageSession, ops: ReadonlyMap<string, Handler<PageSession>>): void;
  unregister(id: number): void;
  baseOps: ReadonlyMap<string, Handler<PageSession>>;
  switchTo: Handler<PageSession>;
  request: AgentdApi['text'];
  lookTarget(): Promise<LookTarget>;
  notifier: ConstructorParameters<typeof StackSource>[0]['notifier'];
  feed: EventSource | null;
  mouseDowns(listener: (at: Point) => void): () => void;
  /** A mouse button is down. */
  buttonsDown(): boolean;
  sample(): AnchorSample;
  avatarHidden(): boolean;
  frontFullscreen(): boolean;
  systemNotes(): boolean;
  covers(): Rect[];
  /** `PanelOptions.blur`; absent where the system draws none. */
  blur?: PanelOptions['blur'];
  reserved(): Rect[];
  bust(): Bust | null;
  hover(): { present: boolean; within(grow: number): boolean };
  state(): Record<string, unknown>;
  actions: Omit<DesktopActionPorts, 'quickInput' | 'resetBoxes' | 'openStack' | 'openUnread'>;
  present(token: string, side: 'left' | 'right', phase: 'open' | 'close'): boolean;
  playSound(): void;
  openMain(route: string): void;
  /** Files let go on the bubble; false when some were left because her engine `opens` none. */
  drop(paths: string[], opens: boolean): boolean;
  guard: WebGuardPorts;
  unread(): { count: number; text: string } | null;
  dockChanged(): void;
  ringOpened(): void;
  systemPaused(): boolean;
  /** Since the user's last input. */
  idleSeconds(): number;
  log(line: string): void;
}

/** One tick's reads of her sample and the pointer. */
type Reads = Pick<DesktopOptions, 'sample' | 'mouse'>;

const TICK_MS = 1000 / 30;
/** Points. */
const CLICK_SLOP = 6;
const FRAME_MS = 1000 / 60;
/** Without input this long, the user is not at the computer. */
const AWAY_S = 60;
/** An agentd away for less, as in a restart, is not told. */
const PRESENCE_OFFLINE_MS = 3000;
const TEST_COMMAND = /^--open-desktop-command=(ring|input|console)(?:@(\d+))?$/;
const OFFSETS_FILE = 'desktop-offsets.json';
const VOICE_CHANGED_ID = 'voice-changed';
const REMOVED_VOICE = 'gsv_remote';
const VOICE_UNSPOKEN_ID = 'voice-unspoken';
const ONLY_LISTED_ID = 'only-listed';
const OLD_TITLES_ID = 'old-titles';
const TOLD_IDS: unknown[] = [VOICE_HINT_ID, VOICE_CHANGED_ID, VOICE_UNSPOKEN_ID, ONLY_LISTED_ID, OLD_TITLES_ID];
/** Points. */
const COMPACT_HEIGHT = 200;
/** Longer than a click takes. */
const TRAY_CLICK_MS = 500;
/** The panels whose pages read the feed. */
const FED = ['bubble', 'chip', 'mood'] as const;
type Fed = typeof FED[number];
const isFed = (kind: PanelKind): kind is Fed => (FED as readonly PanelKind[]).includes(kind);

interface DockView { open: boolean; talking?: boolean; over?: boolean; side: 'left' | 'right' | 'above' | 'split'; compact: boolean }

export class DesktopAssembly {
  readonly source: StackSource;
  private readonly o: DesktopOptions;
  private readonly state = new PushSource('state');
  private readonly presence = new PushSource('presence', { volatile: ['sampled_at', 'seq'] });
  private readonly command = new PushSource('command', { replay: false });
  private readonly consoleCommand = new PushSource('command', { replay: false });
  private bubbleStartup: DesktopCommand[] = [];
  /** Those of `bubbleStartup` that open the input. */
  private inputStartup: DesktopCommand[] = [];
  /** For each pending open, the topics deleted since it began. */
  private readonly openingUnread = new Set<Set<string>>();
  private bubbleStartupPage: { page: PageSession; generation: number } | null = null;
  /** `kind`'s commands: what opened it goes out before the page it loads listens, so a new subscriber gets it first. */
  private commands(kind: PanelKind, page: PageSession): EventSource {
    return {
      subscribe: (onEvent) => {
        const cancel = (kind === 'console' ? this.consoleCommand : this.command).subscribe(onEvent);
        for (const command of this.opening(kind, page)) onEvent({ event: 'command', id: null, data: JSON.stringify(command) });
        return cancel;
      },
    };
  }
  private opening(kind: PanelKind, page: PageSession): DesktopCommand[] {
    if (kind === 'cmd') return this.follow.openCommand ? [this.follow.openCommand] : [];
    if (kind === 'console') return this.follow.consoleId === null ? [] : [{ kind: 'openConsole', id: this.follow.consoleId }];
    if (kind !== 'bubble') return [];
    const taker = this.bubbleStartupPage ??= { page, generation: page.generation };
    if (taker.page !== page || taker.generation !== page.generation) this.bubbleStartup = [];
    return this.bubbleStartup.length > 0 || !this.follow.input ? this.bubbleStartup : [this.follow.input];
  }
  private openingFeed: Partial<Record<Fed, StreamEvent[]>> = {};
  /** The read whose answer still counts: a later read or a presence event makes it stale. */
  private presenceRead: symbol | null = null;
  private readonly panels: Record<PanelKind, DesktopPanel>;
  private readonly follow: DesktopFollow;
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickMs: number | null = null;
  /** `toDip` changes only with the displays, and so does the array `screens` returns. */
  private units: { screens: ScreenInfo[]; unit: Map<ScreenInfo, number> } | null = null;
  private started = false;
  private hoverHints = true;
  private dock: DockState = DOCK_IDLE;
  private talking = false;
  /** The pointer on her or on her icons, with or without her hover buttons: her icons tell all that goes on. */
  private near: DockState = DOCK_IDLE;
  private dockSent = '';
  private awaySent = false;
  private dockSide: DockView['side'] = 'right';
  private dockHeard = false;
  private commSent: { open: boolean; side: 'left' | 'right' } | null = null;
  private ringPress: number | null = null;
  /** Its release, until the wheel has its place on the screen. */
  private ringUp: { at: Point; ms: number } | null = null;
  /** Runs from when agentd went, kept once it ran out; null while agentd runs. */
  private offlineTimer: ReturnType<typeof setTimeout> | null = null;
  private offline = false;
  private statusItem: Rect | null = null;
  private consoleAskedAt = -Infinity;
  private unlisten: Cancel | null = null;
  private stopOutsideClicks: Cancel | null = null;
  private presenceWanted = false;
  private presenceShown: boolean | null = null;
  private moodShown = true;
  private openCards = new Set<string>();
  /** Where the user pressed outside of 快速输入, until the button is up. */
  private pressedOutside: Point | null = null;
  /** What is stuck until the user answers: agentd's count (`asked`) and a collaboration step to confirm. */
  private waiting = 0;
  private asked = 0;
  onWaiting: (n: number) => void = () => {};

  constructor(options: DesktopOptions) {
    this.o = options;
    this.source = new StackSource({ request: options.request, avatarHidden: () => options.avatarHidden() || options.appHidden(),
      frontFullscreen: options.frontFullscreen, appHidden: options.appHidden, performing: options.performing, systemNotes: options.systemNotes, playSound: options.playSound, notifier: options.notifier });
    const panel = (kind: PanelKind) => {
      const p: DesktopPanel = new DesktopPanel({
        kind, url: options.url(`/${kind}`), toDip: options.toDip, group: options.group,
        ...(kind !== 'cmd' && kind !== 'console' && { keep: () => !options.avatarHidden() }),
        cursor: options.cursorDip, mouse: options.mouse, register: (contents, page) => {
          options.register(contents, page, this.ops(p));
        },
        unregister: options.unregister, guard: options.guard, log: options.log, passAll: options.clickThroughAll, appHidden: options.appHidden,
        ...(isFed(kind) && { covers: options.covers }), ...(options.blur && { blur: options.blur }), ...(kind === 'mood' && { inert: true }),
        ...(kind === 'bubble' && { waits: () => this.follow.bubbleWaits }),
      });
      p.onVisibility = () => this.kick();
      p.onUserMoved = (frame) => this.follow.userMoved(kind, frame);
      p.onResetOffset = () => {
        this.follow.resetOffset(kind);
        this.kick();
      };
      return p;
    };
    this.panels = { bubble: panel('bubble'), dock: panel('dock'), cmd: panel('cmd'), console: panel('console'), chip: panel('chip'), mood: panel('mood') };
    this.follow = new DesktopFollow(this.panels, options.log, (c) => this.command.send(c), (c) => this.consoleCommand.send(c), new OffsetFile(join(supportDirOf(options.configPath), OFFSETS_FILE), options.log),
      (screen) => this.scaleOf(screen));
    // Without the helper's mouse presses the wheel and the console still close when their panel loses the keyboard.
    this.panels.cmd.onBlur = () => {
      if (this.panels.cmd.presented) this.follow.close('blur');
      this.kick();
    };
    this.panels.console.onBlur = () => {
      if (!this.panels.console.presented || this.follow.wheelOpen) return;
      if (!this.overTray(this.o.mouse())) return this.closeConsole('blur');
      // The OS can take focus at mouse-down, before the tray click is delivered; without one the user went to another app.
      const id = this.follow.consoleId;
      setTimeout(() => { if (this.follow.consoleId === id && !this.panels.console.isKey) this.closeConsole('blur'); }, TRAY_CLICK_MS);
    };
    this.follow.onPresent = (token, side, open) => options.present(token, side, open ? 'open' : 'close');
    this.source.onPush = (ids) => this.pushed(ids);
  }

  get consoleOpen(): boolean { return this.follow.consoleOpen; }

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

  get holdsWalks(): boolean { return this.dockShown || this.quickInputOpen; }

  get stateSource(): EventSource { return this.state; }

  get quickInputOpen(): boolean { return this.follow.input !== null; }

  get wheelOpen(): boolean { return this.follow.wheelOpen; }

  /** A saved 口型同步接口, which is gone, is told on a card at each start until the user had it before them. */
  private tellRemovedVoice(): void {
    if (configStore.peek(this.o.configPath)?.voice_provider === REMOVED_VOICE) {
      this.source.addNotice(VOICE_CHANGED_ID, 'brief', i18n.t('appCommon:stack.voiceChanged'));
    }
  }

  /** What the exclusion list no longer does as an earlier version left it, told at each start until the user heard it or wrote the rules again. */
  private tellOldRules(): void {
    const { onlyListed, patterns } = leftFromBefore(this.o.blacklistPath);
    if (onlyListed) this.source.addNotice(ONLY_LISTED_ID, 'brief', i18n.t('appCommon:stack.onlyListed'), { body: i18n.t('appCommon:stack.onlyListedText') });
    if (patterns) this.source.addNotice(OLD_TITLES_ID, 'brief', i18n.t('appCommon:stack.oldTitles'), { body: i18n.t('appCommon:stack.oldTitlesText') });
  }

  /** Why she is silent when her voice does not speak the reply language: told on a card until the user had it before them. */
  private tellUnspoken(): void {
    if (configStore.peek(this.o.configPath)?.voice_unspoken_told === true) return;
    this.source.addNotice(VOICE_UNSPOKEN_ID, 'brief', i18n.t('appCommon:stack.voiceUnspoken'), { body: i18n.t('appCommon:stack.voiceUnspokenText') });
  }

  /** Her bubble puts a card away once its time is over or the user closed it. */
  private told(id: string): void {
    if (id !== VOICE_CHANGED_ID && id !== VOICE_UNSPOKEN_ID && id !== ONLY_LISTED_ID || this.userAway()) return;
    const failed = (e: unknown) => this.o.log(`desk: ${id} not kept as told: ${errorText(e)}`);
    if (id === ONLY_LISTED_ID) {
      this.o.request('DELETE', '/blacklist', { field: 'mode', value: 'allow' })
        .then(({ status }) => { if (status !== 200) failed(`status=${status}`); }, failed);
      return;
    }
    try {
      configStore.update(this.o.configPath, (saved) => {
        if (id === VOICE_UNSPOKEN_ID) return { ...saved, voice_unspoken_told: true };
        return saved.voice_provider === REMOVED_VOICE ? { ...saved, voice_provider: 'breeze_cpp' } : null;
      });
    } catch (e) {
      failed(e);
    }
  }

  start(): void {
    for (const test of this.o.argv.map((a) => TEST_COMMAND.exec(a)).filter((m) => m !== null)) {
      setTimeout(() => {
        if (!this.started) return;
        if (test[1] === 'input') this.openQuickInput();
        else if (test[1] === 'console') this.openConsole(null);
        else this.open();
      }, Number(test[2] ?? 1) * 1000);
    }
    this.started = true;
    this.awaitAgentd();
    this.tellRemovedVoice();
    this.tellOldRules();
    this.pushState();
    let first = true;
    this.unlisten = this.o.feed?.subscribe((e) => {
      if (e.event === 'line' || e.event === 'turn_accepted') {
        this.wakeForLine();
        this.keepForOpening(e);
      } else if (e.event === 'conversation' || e.event === 'agent_run') this.keepForOpening(e);
      else if (e.event === 'mood') {
        if (!this.panels.mood.loaded && this.moodShown && !this.o.avatarHidden()) this.startPanel('mood');
        this.keepForOpening(e);
      } else if (first && e.event === 'stream') {
        first = false;
        void this.pollPresence();
      } else if (e.event === 'presence') this.presenceEvent(e.data);
      else if (e.event === 'voice_unspoken') this.tellUnspoken();
      else if (e.event === 'reset' || e.event === 'gap') this.forgetOpening();
    }, () => { void this.pollPresence(); }) ?? null;
  }

  pushState(dock = this.dockView(this.o.sample().body)): void {
    this.dockSent = JSON.stringify(dock);
    this.awaySent = this.userAway();
    const state = this.o.state(), presenceShown = state.showPresence !== 'off';
    this.hoverHints = state.showHoverHints !== false;
    this.syncClock();
    this.syncPresenceDemand();
    if (!presenceShown && this.panels.chip.loaded) {
      this.panels.chip.stop();
      delete this.openingFeed.chip;
    } else if (presenceShown && this.presenceShown === false && this.started && !this.o.avatarHidden()) this.startPanel('chip');
    this.presenceShown = presenceShown;
    this.moodShown = state.showMood !== false;
    if (!this.moodShown && this.panels.mood.loaded) {
      this.panels.mood.stop();
      delete this.openingFeed.mood;
    }
    if (this.started) this.wakeForNotice();
    this.source.tellOpen();
    const live = state.live as { on: boolean; pending: number } | undefined, waiting = this.asked + (live?.on && live.pending ? 1 : 0);
    if (waiting !== this.waiting) this.onWaiting(this.waiting = waiting);
    this.state.send({ ...state, dock, waiting, unread: this.o.unread(), away: this.awaySent, performing: this.o.performing() });
  }

  private userAway(): boolean { return this.o.systemPaused() || this.o.idleSeconds() >= AWAY_S; }

  inboxChanged(): void {
    if (this.started && this.o.unread() !== null && this.chipWanted()) this.startPanel('chip');
    this.pushState();
  }

  /** What failed; `receipt`: what worked, which no system notification repeats. */
  notice(text: string, receipt = false): void {
    const draw = () => this.tellBubble({ kind: 'notice', text });
    if (receipt) draw();
    else this.source.tellFailure(text, draw);
  }

  bringToFront(): void {
    this.tellBubble({ kind: 'expandStack' });
    this.kick();
  }

  agentd(running: boolean): void {
    if (running) {
      this.stopAwaiting();
      // A new agentd has not heard of the open box.
      this.commSent = null;
      this.kick();
      this.source.start(this.o.feed);
    } else {
      this.source.stop();
      this.forgetOpening();
      this.setAsked(0);
      this.awaitAgentd();
    }
  }

  private awaitAgentd(): void {
    if (!this.started) return;
    this.offlineTimer ??= setTimeout(() => {
      this.offline = true;
      this.presence.send({ offline: true });
      if (this.chipWanted()) this.startPanel('chip');
    }, PRESENCE_OFFLINE_MS);
  }

  private stopAwaiting(): void {
    clearTimeout(this.offlineTimer ?? undefined);
    this.offlineTimer = null;
    this.offline = false;
  }

  private setAsked(count: number): void {
    if (count === this.asked) return;
    this.asked = count;
    this.pushState();
  }

  stop(): void {
    this.started = this.presenceWanted = false;
    this.resetOutsideClicks();
    if (this.timer) clearInterval(this.timer);
    this.timer = this.tickMs = null;
    this.stopAwaiting();
    this.unlisten?.();
    this.unlisten = null;
    this.source.stop();
    for (const p of Object.values(this.panels)) p.stop();
    this.forgetOpening();
    this.openingFeed = {};
  }

  setClicksAgain(): void {
    for (const p of Object.values(this.panels)) p.setClicksAgain();
  }

  resetOffsets(): void {
    this.follow.resetOffsets();
    this.kick();
  }

  /** The wheel at her chest, or at the pointer without her. */
  open(): void {
    const body = this.o.sample().body;
    this.openAt(body ? { x: body.x + body.w / 2, y: body.y + CHEST * body.h } : this.o.mouse(), false);
  }

  openWheel(at: Point, held = false): void {
    this.openAt(at, true);
    this.ringPress = held ? performance.now() : null;
  }

  ringPointer(phase: 'move' | 'up', at: Point): void {
    const since = this.ringPress;
    if (since === null) return;
    if (phase === 'move') {
      const p = this.follow.wheelOpen ? this.panels.cmd.pagePoint(at) : null;
      if (p) this.command.send({ kind: 'ringPointer', phase, ...p });
      return;
    }
    this.ringPress = null;
    this.ringUp = { at, ms: Math.round(performance.now() - since) };
    this.sendRingUp();
  }

  private sendRingUp(): void {
    const p = this.ringUp && this.follow.wheelOpen ? this.panels.cmd.pagePoint(this.ringUp.at) : null;
    if (!p) return;
    this.command.send({ kind: 'ringPointer', phase: 'up', ...p, ms: this.ringUp!.ms });
    this.ringUp = null;
  }

  private openAt(centre: Point, at: boolean): void {
    this.follow.closeConsole('wheel');
    this.o.group.check();
    // `stop` forgets the crashes, after which `start` would load nothing.
    if (this.panels.cmd.failed || !this.panels.cmd.loaded) {
      this.follow.close();
      this.panels.cmd.stop();
    }
    this.panels.cmd.start();
    if (!this.follow.wheelOpen) this.command.send({ kind: 'close' });
    this.ringPress = this.ringUp = null;
    // The wheel gets her screen first, which `desktop.onState` does not follow as she walks.
    this.pushState();
    this.o.ringOpened();
    this.resetOutsideClicks();
    this.follow.openWheel(centre, this.o.screens(), at);
    this.hoverTick();
    this.kick();
  }

  close(): void {
    this.follow.close();
    this.kick();
  }

  /** A second click while the page is still loading keeps the first request alive; one that did not show in HANG_MS is loaded again. */
  toggleConsole(statusItem: Rect): void {
    const panel = this.panels.console;
    if (panel.failed || (this.consoleOpen && !panel.presented && performance.now() - this.consoleAskedAt > HANG_MS)) {
      this.closeConsole('retry');
      panel.stop();
    } else if (this.consoleOpen) {
      if (panel.presented) this.closeConsole('tray');
      else this.o.log('desk: console still opening');
      return;
    }
    this.openConsole(statusItem);
  }

  openConsole(statusItem: Rect | null): void {
    this.follow.close();
    this.o.group.check();
    if (!this.panels.console.loaded) this.panels.console.stop();
    this.panels.console.start();
    if (!this.follow.consoleOpen) this.consoleCommand.send({ kind: 'close' });
    this.statusItem = statusItem;
    this.consoleAskedAt = performance.now();
    this.resetOutsideClicks();
    this.follow.openConsole(statusItem);
    this.kick();
  }

  closeConsole(reason = 'command'): void {
    this.follow.closeConsole(reason);
    this.kick();
  }

  openQuickInput(first?: DesktopCommand, localId?: string): string {
    const input: InputOpen = { kind: 'open', mode: 'input', inputId: localId ?? randomUUID() };
    if (this.follow.input?.inputId === input.inputId) return input.inputId;
    this.bubbleStartup = this.panels.bubble.isPutOff ? this.startupWithoutInput() : [];
    this.resetOutsideClicks();
    this.inputStartup = [...(first ? [first] : []), input];
    if (!localId) this.wakeBubble(this.inputStartup);
    this.follow.openQuickInput(input, first, localId !== undefined);
    this.heardWalks();
    this.kick();
    return input.inputId;
  }

  /** The shortcut closes the box it opened; one that has not the keyboard gets it instead. */
  toggleQuickInput(): void {
    if (this.quickInputOpen && this.panels.bubble.isKey) this.follow.leaveQuickInput('hotkey');
    else if (this.quickInputOpen && this.panels.bubble.presented) this.panels.bubble.takeKey();
    else this.openQuickInput();
  }

  private startupWithoutInput(): DesktopCommand[] {
    return this.bubbleStartup.filter((c) => !this.inputStartup.includes(c));
  }

  closeQuickInput(inputId: string): void {
    if (this.follow.input?.inputId !== inputId) return;
    this.bubbleStartup = this.bubbleStartupPage === null ? this.startupWithoutInput() : [];
    this.follow.closeQuickInput();
    this.heardWalks();
    this.kick();
  }

  private reportComm(): void {
    const open = this.quickInputOpen, side = open ? this.follow.sideOf('bubble') : this.commSent?.side;
    if (!side || (this.commSent ? this.commSent.open === open && this.commSent.side === side : !open)) return;
    this.commSent = { open, side };
    const fact = { panel: 'comm', open, side };
    void this.o.request('POST', '/context/panel', fact).then(
      (r) => { if (r.status !== 204) this.o.log(`desk: panel post status=${r.status}`); },
      () => this.o.log('desk: panel post failed'));
  }

  private heardWalks(): void {
    if (this.holdsWalks === this.dockHeard) return;
    this.dockHeard = this.holdsWalks;
    this.o.dockChanged();
  }

  private overTray(at: Point): boolean {
    const bounds = this.o.trayBounds() ?? this.statusItem;
    return bounds !== null && boxContains(bounds, at);
  }

  /** A press on the menu bar button is left to its click, which closes the console. */
  private mouseDown(at: Point): void {
    if (!this.follow.closesOnOutsideClick) return;
    this.pressedOutside = this.quickInputOpen && !this.onHers(at) ? at : null;
    if (this.follow.consoleOpen && this.overTray(at)) return;
    if (!this.panels.console.contains(at)) this.follow.closeConsole('outside');
    if (!this.panels.cmd.contains(at)) this.follow.close('outside');
    this.kick();
  }

  /** On her, a panel of hers, the downloads or the menu bar button. */
  private onHers(at: Point): boolean {
    return this.overTray(at) || this.o.hover().within(0) || Object.values(this.panels).some((p) => p.takes(at)) || this.o.reserved().some((r) => boxContains(r, at));
  }

  /** A press elsewhere counts once it is let go where it was: a drag brings a file or marks text for the box. */
  private outsideTick(mouse: Point): void {
    const at = this.pressedOutside;
    if (!at) return;
    if (Math.hypot(mouse.x - at.x, mouse.y - at.y) > CLICK_SLOP * this.unitAt(at)) this.pressedOutside = null;
    else if (!this.o.buttonsDown()) {
      this.pressedOutside = null;
      this.follow.leaveQuickInput('outside');
    }
  }

  private pushed(ids: string[]): void {
    // Stopping agentd publishes the remaining local notices. During quit their windows are already closed.
    if (!this.started) return;
    // A push comes at each change of any card: only a card that was not up at the last one wakes a reaped bubble.
    const away = new Set(this.source.snapshot().cards.filter((c) => c.collapsed === true).map((c) => c.id));
    const open = ids.filter((id) => !away.has(id));
    if (open.some((id) => !this.openCards.has(id))) this.wakeBubble();
    this.openCards = new Set(open);
    this.wakeForNotice();
    const presenting = ids.some((id) => this.source.presents(id));
    if (presenting && !this.panels.bubble.isShown && !this.o.performing()) this.follow.present(randomUUID());
    else if (!presenting) this.follow.dismissPresent();
  }

  private tellBubble(command: DesktopCommand): void {
    this.wakeBubble([command]);
    this.command.send(command);
  }

  private wakeBubble(commands: DesktopCommand[] = []): void {
    if (!this.panels.bubble.loaded) this.bubbleStartup = [];
    if (commands.length > 0 && !this.panels.bubble.isShown) {
      // What opened an input that no page has taken yet stays before it, and so does all that a page not asked for yet is to get.
      this.bubbleStartup = [...(this.bubbleStartupPage === null && (this.quickInputOpen || this.panels.bubble.isPutOff) ? this.bubbleStartup : []), ...commands];
      this.bubbleStartupPage = null;
    }
    if (!this.panels.bubble.loaded) this.startPanel('bubble');
    this.syncPresenceDemand();
  }

  private startPanel(kind: Fed): void {
    if (!this.panels[kind].loaded) this.openingFeed[kind] = [];
    // Tells whether she has been heard.
    if (kind === 'bubble' && !this.panels.bubble.loaded) this.followTick();
    this.panels[kind].start();
    this.syncClock();
  }

  /** A reminder, a failure, a drop on her, what the talk key has to say and what is told about her voice show in a bubble not loaded yet too. */
  private wakeForNotice(): void {
    if (!this.panels.bubble.loaded && !this.o.avatarHidden()
      && this.source.snapshot().cards.some((c) => (c.variant === 'reminder' || c.variant === 'failed' || c.variant === 'drop' || TOLD_IDS.includes(c.id)) && c.collapsed !== true)) this.wakeBubble();
  }

  private wakeForLine(): void {
    if (!this.panels.bubble.loaded) this.wakeBubble();
    if (!this.panels.chip.loaded && this.chipWanted()) this.startPanel('chip');
  }

  /** Discard the old talk, including a reopened unread still on the way to its page. */
  private forgetOpening(topic?: string): void {
    this.bubbleStartup = this.bubbleStartup.filter((c) => c.kind !== 'reopen' || (topic !== undefined && unreadTopic(c.item) !== topic));
    if (topic !== undefined) {
      for (const deleted of this.openingUnread) deleted.add(topic);
      return;
    }
    this.openingUnread.clear();
    for (const kind of FED) if (this.openingFeed[kind]) this.openingFeed[kind] = [];
  }

  /** Kept for a loading page to replay; a deleted conversation's lines go. */
  private keepForOpening(event: StreamEvent): void {
    const data = event.event === 'conversation' ? asObject(parseJson(event.data)) : null;
    if (data?.action === 'cleared') this.forgetOpening();
    const deleted = data?.action === 'deleted' && typeof data.conversation_id === 'string' ? data.conversation_id : null;
    if (deleted !== null) this.forgetOpening(deleted);
    for (const kind of FED) {
      const queued = this.openingFeed[kind]?.filter((e) => deleted === null || asObject(parseJson(e.data))?.conversation_id !== deleted);
      if (!queued) continue;
      queued.push(event);
      this.openingFeed[kind] = queued.slice(-64);
    }
  }

  private wantsHover(): boolean {
    if (!this.started || this.o.systemPaused()) return false;
    if (dockOpen(this.dock) || dockOpen(this.near)) return true;
    return !this.o.avatarHidden() && !this.o.clickThroughAll() && !this.o.performing() && !this.follow.wheelOpen && (this.hoverHints || this.presenceShown !== false);
  }

  private wantsFollow(): boolean {
    return !this.o.systemPaused() && (this.follow.wantsTicks || Object.values(this.panels).some((p) => p.isHeld || p.isPutOff));
  }

  syncClock(): void {
    const hover = this.wantsHover();
    if (!hover) this.dock = this.near = DOCK_IDLE;
    const follow = this.wantsFollow(), ms = follow && this.follow.atFrameRate ? FRAME_MS : follow || hover ? TICK_MS : null;
    if (ms === this.tickMs) return;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = ms === null ? null : setInterval(() => this.onTick(), ms);
    this.tickMs = ms;
  }

  private onTick(): void {
    if (this.o.systemPaused()) return this.syncClock();
    let sample: ReturnType<Reads['sample']> | null = null, mouse: Point | null = null;
    const reads: Reads = { sample: () => (sample ??= this.o.sample()), mouse: () => (mouse ??= this.o.mouse()) };
    const was = dockOpen(this.dock);
    if (this.wantsHover()) this.hoverTick(reads);
    // The hover tick that opens or closes the dock ran the follower too.
    if (dockOpen(this.dock) === was && this.wantsFollow()) this.followTick(reads);
    if (this.userAway() !== this.awaySent) this.pushState();
    this.syncClock();
  }

  private hoverTick(reads: Reads = this.o): void {
    if (this.o.systemPaused() || (this.o.avatarHidden() && !dockOpen(this.dock) && !dockOpen(this.near))) return this.syncClock();
    const s = reads.sample();
    // Read while she walks, a pointer at rest counts as moved when she stops.
    if (s.moving && this.dock.phase === 'idle' && this.near.phase === 'idle') return;
    const h = this.o.hover(), placed = this.follow.placedCard('dock');
    const p = reads.mouse(), unit = this.unitAt(p);
    const blocked = !h.present || this.o.clickThroughAll() || this.o.performing() || s.dragging || s.moving || this.follow.wheelOpen;
    const was = dockOpen(this.dock);
    const at = { p, enter: h.within(ENTER_GROW * unit), keep: h.within(KEEP_GROW * unit), body: s.body, unit }, now = performance.now() / 1000;
    this.dock = dockStep(this.dock, { ...at, dock: placed?.card ?? null,
      blocked: blocked || !this.hoverHints || (!this.talking && !this.follow.dockHasRoom()), held: this.talking }, now);
    this.near = dockStep(this.near, { ...at, dock: this.follow.placedCard('chip')?.card ?? null, blocked: blocked || this.presenceShown === false, 
      held: dockOpen(this.dock) || this.panels.chip.takes(p) }, now);
    if (!was && dockOpen(this.dock)) this.panels.dock.start();
    const view = this.dockView(s.body);
    if (JSON.stringify(view) !== this.dockSent) this.pushState(view);
    this.heardWalks();
    if (dockOpen(this.dock) !== was) this.kick(reads);
    else this.syncClock();
  }

  private dockView(body: Rect | null): DockView {
    const side = this.follow.placedCard('dock')?.side;
    if (side) this.dockSide = side === 'left' || side === 'above' || side === 'split' ? side : 'right';
    return { open: dockOpen(this.dock), ...(this.talking && { talking: true }), ...(dockOpen(this.near) && { over: true }), side: this.dockSide,
      compact: !!body && body.h < COMPACT_HEIGHT * this.unitAt({ x: body.x + body.w / 2, y: body.y }) };
  }

  private unitAt(p: Point): number {
    const screens = this.o.screens(), on = screens.find((s) => boxContains(s.frame, p)) ?? screens[0];
    return on ? this.scaleOf(on) : 1;
  }

  private scaleOf(s: ScreenInfo): number {
    const screens = this.o.screens();
    if (this.units?.screens !== screens) this.units = { screens, unit: new Map() };
    let unit = this.units.unit.get(s);
    if (unit === undefined) this.units.unit.set(s, unit = placementScale(s.frame, this.o.toDip));
    return unit;
  }

  private syncPresenceDemand(): void {
    const want = this.started && (!this.o.avatarHidden() || this.follow.consoleOpen || this.follow.wheelOpen
      || this.quickInputOpen || this.panels.bubble.isShown);
    if (want === this.presenceWanted) return;
    this.presenceWanted = want;
    if (want) void this.pollPresence();
  }

  private async pollPresence(): Promise<void> {
    if (!this.presenceWanted) return;
    const read = this.presenceRead = Symbol('presence read');
    try {
      const reply = await this.o.request('GET', '/desktop/presence');
      if (reply.status !== 200) throw new Error(`HTTP ${reply.status}`);
      if (this.presenceWanted && this.presenceRead === read) this.takePresence(JSON.parse(reply.body));
    } catch (e) {
      slip(e);
      // She was hidden when agentd went.
      if (this.offline && this.chipWanted()) this.startPanel('chip');
    }
  }

  /** The feed's replay keeps only the newest presence; the older ones come without their value. */
  private presenceEvent(data: string): void {
    const presence = JSON.parse(data);
    if (!('role' in presence)) return;
    // The menu bar shows the count with every panel closed too.
    if (!this.presenceWanted) return this.setAsked(presence.pending.waiting);
    this.presenceRead = null;
    this.takePresence(presence);
  }

  private takePresence(presence: Record<string, unknown>): void {
    this.presence.send(presence);
    this.setAsked((presence.pending as { waiting: number }).waiting);
    if (!this.panels.chip.loaded && this.chipWanted()) this.startPanel('chip');
  }

  private chipWanted(): boolean {
    return !this.o.avatarHidden() && this.presenceShown !== false;
  }

  /** A reopened wheel, console or quick input must not inherit the previous one's press subscription, nor a press still down. */
  private resetOutsideClicks(): void {
    this.stopOutsideClicks?.();
    this.stopOutsideClicks = null;
    this.pressedOutside = null;
  }

  private kick(reads: Reads = this.o): void {
    this.followTick(reads);
    this.syncPresenceDemand();
    if (this.started && this.follow.closesOnOutsideClick) this.stopOutsideClicks ??= this.o.mouseDowns((at) => this.mouseDown(at));
    else this.resetOutsideClicks();
    this.syncClock();
  }

  /** The panels' pointer polls first, so the follower sees this tick's freeze. */
  private followTick(reads: Reads = this.o): void {
    const panels = Object.values(this.panels);
    const cursor = panels.some((p) => p.isShown) ? this.o.cursorDip() : undefined;
    for (const p of panels) p.tick(cursor);
    this.outsideTick(reads.mouse());
    this.follow.bust = this.o.bust();
    this.follow.reserve(this.o.reserved());
    const s = reads.sample();
    this.follow.tick({
      ...s, hidden: this.o.avatarHidden(), frontFullscreen: this.o.frontFullscreen(), screens: this.o.screens(),
      placement: s.placement && placementBox(s.placement.x, s.placement.y, s.placement.scale * this.unitAt(s.placement)),
    }, reads.mouse());
    this.sendRingUp();
    this.reportComm();
  }

  private ops(p: DesktopPanel): ReadonlyMap<string, Handler<PageSession>> {
    const kind = p.kind;
    const talk = this.o.actions.talk;
    const action = desktopAction<PageSession>({
      ...this.o.actions,
      quickInput: (scope) => this.openQuickInput(scope ? { kind: 'scope', ...scope } : undefined),
      resetBoxes: () => this.resetOffsets(),
      openStack: () => this.bringToFront(),
      openUnread: () => {
        const deleted = new Set<string>();
        this.openingUnread.add(deleted);
        void this.o.request('POST', '/desktop/inbox/unread/open').then((reply) => {
          if (!this.openingUnread.delete(deleted)) return;
          const item = reply.status === 200 ? unreadItem(asObject(parseJson(reply.body))?.item) : null;
          const topic = item && unreadTopic(item);
          if (item && (!topic || !deleted.has(topic))) this.tellBubble({ kind: 'reopen', item });
        }, (e) => {
          this.openingUnread.delete(deleted);
          this.o.log(`desk: unread not opened: ${errorText(e)}`);
        });
      },
      ...(talk && { talk: (phase: PressPhase, page: unknown) => {
        if (phase === 'down') {
          this.talking = true;
          this.pushState();
        }
        talk(phase, page);
      } }),
    });
    const cardId = (id: unknown): string => {
      if (!isKey(id, 256)) throw new BridgeFailure('invalid_args', 'card id');
      return id;
    };
    const own: [string, Handler<PageSession>][] = [
      ...(this.o.feed && isFed(kind) ? [['feed.subscribe', ([id], page) => {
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
      ['desktop.onCommand', (args, page) => watch('desktop.onCommand', this.commands(kind, page))(args, page)],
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
      ['window.setBlur', ([b]) => {
        const blur = b as Record<string, unknown> | null, clip = blur?.clip as Record<string, unknown> | undefined;
        if (blur && !finite(blur.alpha, clip?.radius)) throw new BridgeFailure('invalid_args', 'Blur | null');
        const [box, seen] = blur ? parseRegions([blur, clip]) : [];
        p.setBlur(box && seen ? { ...box, alpha: blur!.alpha as number, clip: { ...seen, radius: clip!.radius as number } } : null);
        return null;
      }],
      ['window.setContentSize', ([s]) => {
        const o = s as Record<string, unknown> | null;
        const width = finiteNumber(o?.width), height = finiteNumber(o?.height);
        if (width === null || height === null || width <= 0 || height <= 0) {
          throw new BridgeFailure('invalid_args', '{width, height}, finite and positive');
        }
        p.setContentSize({ w: width, h: height }, o?.failed === true);
        this.kick();
        return null;
      }],
      ['window.close', ([id]) => {
        // Of the one it shows: the next may have opened since.
        if (kind === 'cmd') {
          if (id === this.follow.openCommand?.id) this.close();
        } else if (kind === 'console') {
          if (id === this.follow.consoleId) this.closeConsole('page');
        } else p.close();
        return null;
      }],
      ['window.takeKey', ([inputId]) => {
        if (kind === 'bubble' && typeof inputId === 'string' && inputId) this.openQuickInput(undefined, inputId);
        else p.takeKey();
        return null;
      }],
      ['window.releaseKey', ([inputId]) => {
        if (kind === 'cmd') this.close();
        else if (kind === 'console') this.closeConsole();
        else if (kind === 'bubble' && typeof inputId === 'string') this.closeQuickInput(inputId);
        else if (kind !== 'bubble' || !this.quickInputOpen) p.releaseKey();
        return null;
      }],
      ['desktop.say', async ([request]) => {
        const { attachWindow, ...line } = asObject(request) ?? {};
        if (!attachWindow || line.look_window) return say(line, this.o.request, this.o.log);
        const target = await this.o.lookTarget();
        if ('why' in target) {
          this.o.log(`QUICKINPUT web say attach refused(${target.why})`);
          return { ok: false, reason: 'rejected', detail: i18n.t(`appCommon:look.why.${target.why}`) };
        }
        return say({ ...line, look: true, look_window: target.window }, this.o.request, this.o.log);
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
      ['desktop.drop', ([paths, opens]) => {
        if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string') || typeof opens !== 'boolean') throw new BridgeFailure('invalid_args', 'dropped files');
        // A picture dragged out of a web page has no path.
        const files = paths.filter((p) => p !== '');
        if (files.length === 0) throw new BridgeFailure('failed', i18n.t('appMain:drop.noFile'));
        return this.o.drop(files, opens);
      }],
      ['desktop.notice', ([text, receipt]) => {
        if (typeof text !== 'string' || text.trim() === '' || [...text].length > 200) throw new BridgeFailure('invalid_args', 'a line of at most 200 characters');
        this.notice(text, receipt === true);
        return null;
      }],
      ['desktop.action', async (args, page) => {
        if (args[0] === 'collaborate' && args[1] !== 'focus' && args[1] !== 'stop' &&
            (kind !== 'cmd' || !this.wheelOpen || !p.isShown)) {
          throw new BridgeFailure('invalid_args', 'a visible wheel');
        }
        const result = await action(args, page);
        if (kind === 'dock' && args[0] !== 'talk') {
          this.dock = DOCK_IDLE;
          this.hoverTick();
        }
        return result;
      }],
      ['stack.decide', ([id]) => { this.source.decide(cardId(id)); return null; }],
      ['stack.collapse', ([id]) => {
        this.source.collapse(cardId(id));
        this.told(cardId(id));
        return null;
      }],
    ];
    if (kind === 'console' || kind === 'cmd') own.push(['character.switchTo', (args, page) => {
      if (!(kind === 'console' ? this.consoleOpen : this.wheelOpen) || !p.presented) throw new BridgeFailure('unavailable', kind);
      return this.o.switchTo(args, page);
    }]);
    return new Map([...this.o.baseOps, ...own]);
  }
}
