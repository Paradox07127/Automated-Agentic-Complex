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
import { type Bust, CHEST, type PanelKind } from '../../common/desktop-layout.ts';
import { parseSay, say } from '../../common/desktop-say.ts';
import type { LookTarget } from '../../common/screen-context.ts';
import { parseJson } from '../../common/json.ts';
import { unreadItem } from '../../common/menus.ts';
import type { Cancel, EventSource, PageSession, StreamEvent } from '../../common/page.ts';
import { boxContains } from '../../common/c3.ts';
import { asObject, errorText, finiteNumber } from '../../../../../protocol/ui-bridge/values.mts';
import type { AvatarPlacement, Point, Rect, ScreenInfo } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { VOICE_HINT_ID } from '../../common/stack-cards.ts';
import { StackSource } from '../../common/stack-source.ts';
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

export interface DesktopOptions {
  configPath: string;
  argv: readonly string[];
  makeWindow(kind: PanelKind): BrowserWindow;
  group: Pick<PanelGroup, 'request' | 'opens'>;
  url(route: string): string;
  toDip(r: Rect): Rectangle;
  screens(): ScreenInfo[];
  cursorDip(): { x: number; y: number };
  mouse(): { x: number; y: number };
  clickThroughAll(): boolean;
  register(contents: WebContents, page: PageSession, ops: ReadonlyMap<string, Handler<PageSession>>): void;
  unregister(id: number): void;
  baseOps: ReadonlyMap<string, Handler<PageSession>>;
  request: AgentdApi['text'];
  lookTarget(): Promise<LookTarget>;
  marks?: TurnMarks;
  notifier: ConstructorParameters<typeof StackSource>[0]['notifier'];
  feed: EventSource | null;
  mouseDowns(listener: () => void): () => void;
  sample(): { now: number; body: Rect | null; bodyAt: number | null; visual: Rect | null; head?: Rect | null; placement: AvatarPlacement | null;
    dragging: boolean };
  avatarHidden(): boolean;
  frontFullscreen(): boolean;
  covers(): Rect[];
  reserved(): Rect[];
  bust(): Bust | null;
  figure(): string | null;
  hover(): { present: boolean; hints: boolean; within(grow: number): boolean };
  state(): Record<string, unknown>;
  actions: Omit<DesktopActionPorts, 'quickInput' | 'resetBoxes' | 'openStack' | 'openUnread'>;
  present(token: string, side: 'left' | 'right', phase: 'open' | 'close'): boolean;
  playSound(): void;
  openMain(route: string): void;
  guard: WebGuardPorts;
  unread(): { count: number; text: string } | null;
  dockChanged(): void;
  ringOpened(): void;
  systemPaused(): boolean;
  log(line: string): void;
}

/** One tick's reads of her sample and the pointer. */
type Reads = Pick<DesktopOptions, 'sample' | 'mouse'>;

const TICK_MS = 1000 / 30;
const PRESENCE_MS = 10_000;
const PRESENCE_OFFLINE_MS = 3000;
const TEST_COMMAND = /^--open-desktop-command=(ring|input|console)(?:@(\d+))?$/;
const OFFSETS_FILE = 'desktop-offsets.json';
/** Points. */
const COMPACT_HEIGHT = 200;
const SHARED = new Set<PanelKind>(['bubble', 'chip', 'dock']);
const GESTURE_MS = 1_500;

interface DockView { open: boolean; talking?: boolean; side: 'left' | 'right' | 'above' | 'split'; compact: boolean }

export class DesktopAssembly {
  readonly source: StackSource;
  private readonly o: DesktopOptions;
  private readonly state = new PushSource('state');
  private readonly presence = new PushSource('presence', { volatile: ['sampled_at'] });
  private readonly command = new PushSource('command', { replay: false });
  private readonly consoleCommand = new PushSource('command', { replay: false });
  /** The first open loads the page and goes out before the page listens. */
  private readonly cmdCommands: EventSource = {
    subscribe: (onEvent) => {
      const cancel = this.command.subscribe(onEvent);
      const open = this.follow.openCommand;
      if (open) onEvent({ event: 'command', id: null, data: JSON.stringify(open) });
      return cancel;
    },
  };
  private bubbleStartup: DesktopCommand[] = [];
  private bubbleStartupPage: { page: PageSession; generation: number } | null = null;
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
  private openingFeed: Partial<Record<'bubble' | 'chip', StreamEvent[]>> = {};
  private presenceInFlight = false;
  private presenceDirty = false;
  private readonly panels: Record<PanelKind, DesktopPanel>;
  private readonly follow: DesktopFollow;
  private timer: ReturnType<typeof setInterval> | null = null;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  /** `toDip` changes only with the displays, and so does the array `screens` returns. */
  private units: { screens: ScreenInfo[]; unit: Map<ScreenInfo, number> } | null = null;
  private started = false;
  private hoverHints = true;
  private dock: DockState = DOCK_IDLE;
  private talking = false;
  private dockSent = '';
  private dockSide: DockView['side'] = 'right';
  private dockHeard = false;
  private commSent: { open: boolean; side: 'left' | 'right' } | null = null;
  private moving = false;
  private ringPress: number | null = null;
  private failingSince: number | null = null;
  private readonly hotkey: GlobalHotkeys;
  private readonly hotkeyOn: boolean;
  private stackCards = 0;
  private statusItem: Rect | null = null;
  private unlisten: Cancel | null = null;
  private stopOutsideClicks: Cancel | null = null;
  private presenceWanted = false;
  private wokenThought: unknown = null;
  private presenceShown: boolean | null = null;
  private openCards = new Set<string>();
  private readonly pagePanels = new WeakMap<PageSession, DesktopPanel>();

  constructor(options: DesktopOptions) {
    this.o = options;
    this.source = new StackSource({ request: options.request, avatarHidden: options.avatarHidden,
      frontFullscreen: options.frontFullscreen, playSound: options.playSound, notifier: options.notifier });
    const panel = (kind: PanelKind) => {
      const url = options.url(`/${kind}`), shared = SHARED.has(kind);
      const p: DesktopPanel = new DesktopPanel({
        kind, url, toDip: options.toDip,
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
    this.panels = { bubble: panel('bubble'), dock: panel('dock'), cmd: panel('cmd'), console: panel('console'), chip: panel('chip') };
    this.follow = new DesktopFollow(this.panels, options.log, (c) => this.command.send(c), (c) => this.consoleCommand.send(c), new OffsetFile(join(supportDirOf(options.configPath, dirname(options.configPath)), OFFSETS_FILE), options.log),
      (screen) => this.scaleOf(screen));
    // Without the helper's mouse presses the wheel and the console still close when their panel loses the keyboard.
    this.panels.cmd.onBlur = () => {
      this.follow.close();
      if (!this.panels.console.isKey) this.follow.closeConsole();
      this.kick();
    };
    this.panels.console.onBlur = () => {
      if (!this.follow.wheelOpen) this.closeConsole();
    };
    this.hotkey = new GlobalHotkeys({
      register: (accelerator, pressed) => globalShortcut.register(accelerator, pressed),
      unregister: (accelerator) => globalShortcut.unregister(accelerator),
      log: options.log,
      notify: (title, body) => new Notification({ title, body }).show(),
      platform: shellPlatform(),
    });
    this.hotkeyOn = !options.argv.includes('--no-attention');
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

  get holdsWalks(): boolean { return this.dockShown || this.follow.quickInputOpen; }

  get stateSource(): EventSource { return this.state; }

  get quickInputOpen(): boolean { return this.follow.quickInputOpen; }

  get wheelOpen(): boolean { return this.follow.wheelOpen; }

  get quickInputFailed(): string | null { return this.hotkey.failed.get(HOTKEY_IDS.quickInput) ?? null; }

  start(): void {
    const test = this.o.argv.map((a) => TEST_COMMAND.exec(a)).find((m) => m !== null);
    if (test) {
      setTimeout(() => {
        if (!this.started) return;
        if (test[1] === 'input') this.openQuickInput();
        else if (test[1] === 'console') this.openConsole(null);
        else this.open();
      }, Number(test[2] ?? 1) * 1000);
    }
    if (this.hotkeyOn) this.hotkey.register(quickInputHotkey(this.o.configPath, this.o.log), HOTKEY_IDS.quickInput, () => this.openQuickInput());
    this.started = true;
    this.syncPresenceDemand();
    this.syncClock();
    this.unlisten = this.o.feed?.subscribe((e) => {
      if (e.event === 'line' || e.event === 'turn_accepted') this.wakeForLine(e);
      else if (e.event === 'conversation' || e.event === 'agent_run') this.keepForOpening(e);
      else if (e.event === 'presence') void this.pollPresence();
      else if (e.event === 'reset' || e.event === 'gap') this.openingFeed = {};
    }, () => { void this.pollPresence(); }) ?? null;
  }

  hotkeySaved(key: string, name: string): void {
    if (key === 'hotkey_quick_input' && this.hotkeyOn) this.hotkey.update(name, HOTKEY_IDS.quickInput);
    this.pushState();
  }

  pushState(dock = this.dockView(this.o.sample().body)): void {
    this.dockSent = JSON.stringify(dock);
    const state = this.o.state(), presenceShown = state.showPresence !== false;
    this.hoverHints = state.showHoverHints !== false;
    this.syncClock();
    this.syncPresenceDemand();
    if (!presenceShown && this.panels.chip.loaded) {
      this.panels.chip.stop();
      delete this.openingFeed.chip;
    } else if (presenceShown && this.presenceShown === false && this.started && !this.o.avatarHidden()) this.startPanel('chip');
    this.presenceShown = presenceShown;
    if (this.started) this.wakeForNotice();
    this.state.send({ ...state, dock, unread: this.o.unread() });
  }

  inboxChanged(): void {
    if (this.o.unread() !== null && this.chipWanted()) this.startPanel('chip');
    this.pushState();
  }

  notice(text: string): void {
    this.tellBubble({ kind: 'notice', text });
  }

  stroke(token: string): void {
    this.follow.stroke(token);
    this.kick();
  }

  bringToFront(): void {
    this.tellBubble({ kind: 'expandStack' });
    this.source.focusNow();
    this.kick();
  }

  /** A click, Enter or Space in the panel within `GESTURE_MS` stands in for the native confirm of a workspace_write decision. */
  gestured(page: PageSession): boolean {
    const p = this.pagePanels.get(page), now = Date.now();
    return !!p && [p.lastRegionClick, p.lastKeyActivation].some((t) => t !== null && now - t >= 0 && now - t <= GESTURE_MS);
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
    this.unlisten?.();
    this.unlisten = null;
    this.hotkey.stop();
    this.source.stop();
    for (const p of Object.values(this.panels)) p.stop();
    this.openingFeed = {};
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
    this.closeConsole();
    this.openAt(at, true);
    this.ringPress = held ? performance.now() : null;
  }

  ringPointer(phase: 'move' | 'up', at: Point): void {
    const since = this.ringPress;
    if (since === null) return;
    if (phase === 'up') this.ringPress = null;
    const p = this.follow.wheelOpen ? this.panels.cmd.pagePoint(at) : null;
    if (!p) return;
    this.command.send({ kind: 'ringPointer', phase, ...p, ...(phase === 'up' && { ms: Math.round(performance.now() - since) }) });
  }

  setMoving(on: boolean): void {
    this.moving = on;
    this.hoverTick();
  }

  private openAt(centre: Point, at: boolean): void {
    this.panels.cmd.start();
    if (!this.follow.wheelOpen) this.command.send({ kind: 'close' });
    this.ringPress = null;
    // The wheel gets her screen first, which `desktop.onState` does not follow as she walks.
    this.pushState();
    this.o.ringOpened();
    this.follow.openWheel(centre, this.o.screens(), at);
    this.hoverTick();
    this.kick();
  }

  close(): void {
    this.follow.close();
    this.kick();
  }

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

  openQuickInput(first?: DesktopCommand): void {
    this.wakeBubble([...(first ? [first] : []), { kind: 'open', mode: 'input' }]);
    this.follow.openQuickInput(first);
    this.heardWalks();
    this.kick();
  }

  closeQuickInput(): void {
    this.bubbleStartup = [];
    this.follow.closeQuickInput();
    this.heardWalks();
    this.kick();
  }

  private reportComm(): void {
    const open = this.follow.quickInputOpen, side = open ? this.follow.sideOf('bubble') : this.commSent?.side;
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

  /** A press on the menu bar button is left to its click, which closes the console. */
  private mouseDown(): void {
    if (!this.follow.closesOnOutsideClick) return;
    const at = this.o.mouse(), s = this.statusItem;
    if (this.follow.consoleOpen && s && boxContains(s, at)) return;
    if (!this.panels.console.contains(at)) this.follow.closeConsole();
    if (!this.panels.cmd.contains(at)) this.follow.close();
    this.kick();
  }

  private pushed(ids: string[]): void {
    this.stackCards = ids.length;
    // A push comes at each change of any card: only a card that was not up at the last one wakes a reaped bubble.
    const away = new Set(this.source.snapshot().cards.filter((c) => c.collapsed === true).map((c) => c.id));
    const open = ids.filter((id) => !away.has(id));
    if (open.some((id) => !this.openCards.has(id))) this.wakeBubble();
    this.openCards = new Set(open);
    this.wakeForNotice();
    const presenting = ids.some((id) => this.source.presents(id));
    if (presenting && !this.panels.bubble.isShown) this.follow.present(randomUUID());
    else if (!presenting) this.follow.dismissPresent();
  }

  private tellBubble(command: DesktopCommand): void {
    this.wakeBubble([command]);
    this.command.send(command);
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

  private startPanel(kind: 'bubble' | 'chip'): void {
    if (!this.panels[kind].loaded) this.openingFeed[kind] = [];
    this.panels[kind].start();
  }

  /** A reminder, and what the talk key has to say, show in a bubble not loaded yet too. */
  private wakeForNotice(): void {
    if (!this.panels.bubble.loaded && !this.o.avatarHidden()
      && this.source.snapshot().cards.some((c) => (c.variant === 'reminder' || c.id === VOICE_HINT_ID) && c.collapsed !== true)) this.wakeBubble();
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

  /** A deleted conversation's lines kept for a loading page go. */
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
    return !this.o.avatarHidden() && !this.o.clickThroughAll() && !this.moving && !this.follow.wheelOpen && this.hoverHints;
  }

  private wantsFollow(): boolean {
    return !this.o.systemPaused() && this.follow.wantsTicks;
  }

  syncClock(): void {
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
    if (this.o.systemPaused()) return this.syncClock();
    let sample: ReturnType<Reads['sample']> | null = null, mouse: Point | null = null;
    const reads: Reads = { sample: () => (sample ??= this.o.sample()), mouse: () => (mouse ??= this.o.mouse()) };
    const was = dockOpen(this.dock);
    if (this.wantsHover()) this.hoverTick(reads);
    // The hover tick that opens or closes the dock ran the follower too.
    if (dockOpen(this.dock) === was && this.wantsFollow()) this.followTick(reads);
    this.syncClock();
  }

  private hoverTick(reads: Reads = this.o): void {
    if (this.o.systemPaused() || (this.o.avatarHidden() && !dockOpen(this.dock))) return this.syncClock();
    const h = this.o.hover(), s = reads.sample(), placed = this.follow.placedCard('dock');
    const p = reads.mouse(), unit = this.unitAt(p);
    const blocked = !h.present || !h.hints || this.o.clickThroughAll() || s.dragging || this.moving || this.follow.wheelOpen;
    const was = dockOpen(this.dock);
    this.dock = dockStep(this.dock, { p, enter: h.within(ENTER_GROW * unit), keep: h.within(KEEP_GROW * unit), body: s.body,
      dock: placed?.card ?? null, blocked, held: this.talking, unit }, performance.now() / 1000);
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
    return { open: dockOpen(this.dock), ...(this.talking && { talking: true }), side: this.dockSide,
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
    // agentd keeps the same thought for minutes, and the page shows each once.
    const thought = p.thought && p.proactive_speech !== false ? (p.thought as { id?: unknown }).id : null;
    if (thought != null && thought !== this.wokenThought) {
      this.wokenThought = thought;
      this.wakeBubble();
    }
    if (!this.panels.chip.loaded && this.chipWanted()) this.startPanel('chip');
  }

  private chipWanted(): boolean {
    return !this.o.avatarHidden() && this.o.state().showPresence !== false;
  }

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

  private kick(reads: Reads = this.o): void {
    this.followTick(reads);
    this.syncPresenceDemand();
    if (this.started && this.follow.closesOnOutsideClick) this.stopOutsideClicks ??= this.o.mouseDowns(() => this.mouseDown());
    else if (this.stopOutsideClicks) {
      this.stopOutsideClicks();
      this.stopOutsideClicks = null;
    }
    this.syncClock();
  }

  /** The panels' pointer polls first, so the follower sees this tick's freeze. */
  private followTick(reads: Reads = this.o): void {
    const panels = Object.values(this.panels);
    const cursor = panels.some((p) => p.isShown) ? this.o.cursorDip() : undefined;
    for (const p of panels) p.tick(cursor);
    this.follow.bust = this.o.bust();
    this.follow.reserve(this.o.reserved());
    const s = reads.sample();
    this.follow.tick({
      body: s.body, bodyAt: s.bodyAt, hidden: this.o.avatarHidden(), frontFullscreen: this.o.frontFullscreen(), dragging: s.dragging, now: s.now,
      screens: this.o.screens(), placement: s.placement && placementBox(s.placement.x, s.placement.y, s.placement.scale * this.unitAt(s.placement)),
      figure: this.o.figure(), visual: s.visual, head: s.head ?? null,
    }, reads.mouse());
    this.reportComm();
  }

  private ops(p: DesktopPanel): ReadonlyMap<string, Handler<PageSession>> {
    const watch = (op: string, source: EventSource): Handler<PageSession> => ([id], page) => {
      page.subscribe(page.generation, op, subscriptionId(id), source);
      p.markAlive(op);
      return null;
    };
    const kind = p.kind;
    const talk = this.o.actions.talk;
    const action = desktopAction<PageSession>({
      ...this.o.actions,
      quickInput: (scope) => this.openQuickInput(scope ? { kind: 'scope', ...scope } : undefined),
      resetBoxes: () => this.resetOffsets(),
      openStack: () => (this.stackCards === 0 ? this.notice(i18n.t('appMain:desktop.nothingPending')) : this.bringToFront()),
      openUnread: () => {
        void this.o.request('POST', '/desktop/inbox/unread/open').then((reply) => {
          const item = reply.status === 200 ? unreadItem(asObject(parseJson(reply.body))?.item) : null;
          if (item) this.tellBubble({ kind: 'reopen', item });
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
      ['stack.decide', ([id, decision]) => { this.source.decide(cardId(id), decision); return null; }],
      ['stack.collapse', ([id]) => { this.source.collapse(cardId(id)); return null; }],
    ];
    return new Map([...this.o.baseOps, ...own]);
  }
}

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
