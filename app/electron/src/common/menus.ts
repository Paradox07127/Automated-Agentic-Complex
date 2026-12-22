// What the tray menu, the character menu and the menu bar icon are built from.
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { asObject, errorText, finiteNumber } from '../../../../protocol/ui-bridge/values.mts';
import type { ChildState } from './agentd.ts';
import type { AgentdApi } from './c6.ts';
import { parseJson } from './json.ts';
import type { StreamEvent } from './page.ts';

export interface MenuOption { id: string; name: string }

/** A 最近消息 entry. */
export interface MenuAnnouncement { id: string; text: string; time: string; unread: boolean }

/** Her line or thought the bubble put away unseen, as agentd hands it back for the bubble to show again. */
export interface UnreadItem { kind: 'line' | 'thought'; id: string; text: string }

/** agentd's `UnreadItem`, null when `v` is not one. */
export function unreadItem(v: unknown): UnreadItem | null {
  const o = asObject(v);
  return o && (o.kind === 'line' || o.kind === 'thought') && typeof o.id === 'string' && typeof o.text === 'string'
    ? { kind: o.kind, id: o.id, text: o.text } : null;
}

interface InboxRow { id: string; text: string; at: number; sessionId: string | null; unread: boolean }

/** agentd's `/desktop/inbox` as it last answered or its feed `inbox` event last carried it: 最近消息's rows and the status
 *  chip's 未读. A pick and 全部标为已读 go to agentd, and show once its next `inbox` event comes. */
export class Inbox {
  private rowsNow: InboxRow[] = [];
  private unreadNow: { count: number; text: string } | null = null;
  /** Called after each change. */
  onChange: (() => void) | null = null;
  private readonly agentd: Pick<AgentdApi, 'json'> | null;
  private readonly log: (line: string) => void;

  constructor(agentd: Pick<AgentdApi, 'json'> | null, log: (line: string) => void) {
    this.agentd = agentd;
    this.log = log;
  }

  /** A `/feed` event: an `inbox` is taken, and each connection's opening `stream` reads it again. */
  receive(e: StreamEvent): void {
    if (e.event === 'inbox') this.take(parseJson(e.data));
    else if (e.event === 'stream') void this.send('GET', '/desktop/inbox').then((body) => { if (body) this.take(body); });
  }

  /** The submenu's rows, newest first, at the local `HH:mm` each came. */
  rows(): MenuAnnouncement[] {
    return this.rowsNow.map((x) => ({ id: x.id, text: x.text, time: formatClock(x.at * 1000), unread: x.unread }));
  }

  /** `desktop.onState`'s `unread`: how many, and the newest one's text; null with none. */
  unread(): { count: number; text: string } | null {
    return this.unreadNow;
  }

  /** Marks it read; the session it selects, null without one or when it is gone. */
  open(id: string): string | null {
    void this.send('POST', '/desktop/inbox/read', { id });
    return this.rowsNow.find((x) => x.id === id)?.sessionId ?? null;
  }

  markAllRead(): void {
    void this.send('POST', '/desktop/inbox/read', { all: true });
  }

  private take(v: unknown): void {
    const o = asObject(v), unread = asObject(o?.unread);
    if (!o || !Array.isArray(o.recent)) return;
    this.rowsNow = o.recent.flatMap((r) => {
      const x = asObject(r), at = finiteNumber(x?.at);
      return x && typeof x.id === 'string' && typeof x.text === 'string' && at !== null && typeof x.unread === 'boolean'
        ? [{ id: x.id, text: x.text, at, sessionId: typeof x.session_id === 'string' ? x.session_id : null, unread: x.unread }] : [];
    });
    this.unreadNow = unread && typeof unread.count === 'number' && typeof unread.text === 'string' ? { count: unread.count, text: unread.text } : null;
    this.onChange?.();
  }

  /** The 200 body, else null with the failure logged. */
  private async send(method: string, path: string, body?: unknown): Promise<Record<string, unknown> | null> {
    if (!this.agentd) return null;
    try {
      const reply = await this.agentd.json(method, path, body);
      if (reply.status === 200) return reply.body;
      this.log(`inbox ${method} ${path} answered ${reply.status}`);
    } catch (e) {
      this.log(`inbox ${method} ${path} failed: ${errorText(e)}`);
    }
    return null;
  }
}

export interface MenuState {
  recent: MenuAnnouncement[];
  characters: MenuOption[];
  currentCharacter: string | null;
  characterSwitching: boolean;
  /** Config failed to load: the tray menu keeps only the error, 打开主页, 诊断, a grey 重启后台和角色 and 退出. */
  configError: string | null;
  /** 开发者模式 (`devModeOn`): the tray menu shows 诊断 and 对话轮次. */
  devMode: boolean;
}

/** The menu state before anything is known. */
export const MENU_STATE_DEFAULTS: MenuState = {
  recent: [],
  characters: [], currentCharacter: null, characterSwitching: false,
  configError: null, devMode: false,
};

/** The pages' localStorage key for 开发者模式 (web/src/shell/devMode.ts). */
export const DEV_MODE_KEY = 'ef.devMode';

/** 开发者模式 from the pages' saved `ef.devMode`; unset, it follows the pages' build: off in the packaged app's, on in a repo launch's. */
export function devModeOn(saved: unknown, packaged: boolean): boolean {
  return saved === '1' || (saved !== '0' && !packaged);
}

/** The main window's hash routes the menus open. */
export const MENU_ROUTES = {
  home: '/home', conversation: '/chat', diag: '/diag', turns: '/diag?tab=turns', character: '/character', settings: '/settings',
} as const;

// MARK: menu bar icon

type MenuBarLevel = 'running' | 'recovering' | 'failed';

export function childLevel(s: ChildState): MenuBarLevel {
  switch (s.kind) {
    case 'running': return 'running';
    case 'stopped': case 'starting': case 'backoff': return 'recovering';
    case 'portInUse': case 'failed': return 'failed';
  }
}

export interface MenuBarStatus {
  agentdConnected: boolean;
  /** A child process failed or the config failed to load. */
  childFailed: boolean;
  /** agentd is stopped, starting or waiting out a backoff, or the avatar is starting or waiting out a backoff. */
  restarting: boolean;
  pendingApprovals: number;
  recording: boolean;
  avatarHidden: boolean;
  switching: boolean;
  observationPaused: boolean;
  meetingMode: boolean;
  clickThroughAll: boolean;
  /** Epoch seconds; null when quiet is off. */
  quietUntil: number | null;
}

/** The menu bar status's process part; `shown` are the children the menu lists. */
export function processStatus(configFailed: boolean, agentd: ChildState, avatar: ChildState, shown: ChildState[]):
  Pick<MenuBarStatus, 'agentdConnected' | 'childFailed' | 'restarting'> {
  return {
    agentdConnected: agentd.kind === 'running',
    childFailed: configFailed || shown.some((s) => childLevel(s) === 'failed'),
    // The renderer stops on purpose with nothing to draw (a text-only character, or none) or when turned off.
    restarting: childLevel(agentd) === 'recovering' || (avatar.kind !== 'stopped' && childLevel(avatar) === 'recovering'),
  };
}

export type MenuBarIconState = 'normal' | 'pendingApproval' | 'recording' | 'error' | 'restarting' | 'hidden' | 'switching'
  | 'observationPaused' | 'meetingMode' | 'clickThroughAll' | 'quiet';

/** The menu bar icon's state: the key the user holds, then failures, then what waits on the user, then modes. */
export function iconState(s: MenuBarStatus): MenuBarIconState {
  if (s.recording) return 'recording';
  if (s.childFailed) return 'error';
  if (!s.agentdConnected) return s.restarting ? 'restarting' : 'error';
  if (s.pendingApprovals > 0) return 'pendingApproval';
  if (s.restarting) return 'restarting';
  if (s.switching) return 'switching';
  if (s.clickThroughAll) return 'clickThroughAll';
  // Quiet turns meeting and pause on too.
  if (s.quietUntil !== null) return 'quiet';
  if (s.meetingMode) return 'meetingMode';
  if (s.observationPaused) return 'observationPaused';
  if (s.avatarHidden) return 'hidden';
  return 'normal';
}
