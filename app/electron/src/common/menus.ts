import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { asObject, errorText, finiteNumber } from '../../../../protocol/ui-bridge/values.mts';
import type { ChildState } from './agentd.ts';
import type { AgentdApi } from './c6.ts';
import { parseJson } from './json.ts';
import type { StreamEvent } from './page.ts';

export interface MenuOption { id: string; name: string }

interface MenuAnnouncement { id: string; text: string; time: string; unread: boolean }

export interface UnreadItem { kind: 'line' | 'thought'; id: string; text: string }

export function unreadItem(v: unknown): UnreadItem | null {
  const o = asObject(v);
  return o && (o.kind === 'line' || o.kind === 'thought') && typeof o.id === 'string' && typeof o.text === 'string'
    ? { kind: o.kind, id: o.id, text: o.text } : null;
}

interface InboxRow { id: string; text: string; at: number; sessionId: string | null; unread: boolean }

export class Inbox {
  private rowsNow: InboxRow[] = [];
  private unreadNow: { count: number; text: string } | null = null;
  onChange: (() => void) | null = null;
  private readonly agentd: Pick<AgentdApi, 'json'> | null;
  private readonly log: (line: string) => void;

  constructor(agentd: Pick<AgentdApi, 'json'> | null, log: (line: string) => void) {
    this.agentd = agentd;
    this.log = log;
  }

  receive(e: StreamEvent): void {
    if (e.event === 'inbox') this.take(parseJson(e.data));
    else if (e.event === 'stream') void this.send('GET', '/desktop/inbox').then((body) => { if (body) this.take(body); });
  }

  rows(): MenuAnnouncement[] {
    return this.rowsNow.map((x) => ({ id: x.id, text: x.text, time: formatClock(x.at * 1000), unread: x.unread }));
  }

  unread(): { count: number; text: string } | null {
    return this.unreadNow;
  }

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
  configError: string | null;
  devMode: boolean;
}

export const MENU_STATE_DEFAULTS: MenuState = {
  recent: [],
  characters: [], currentCharacter: null, characterSwitching: false,
  configError: null, devMode: false,
};

/** The pages' localStorage key (web/src/shell/devMode.ts). */
export const DEV_MODE_KEY = 'ef.devMode';

/** Unset, it follows the pages' build: off in the packaged app's, on in a repo launch's. */
export function devModeOn(saved: unknown, packaged: boolean): boolean {
  return saved === '1' || (saved !== '0' && !packaged);
}

export const MENU_ROUTES = {
  home: '/home', conversation: '/chat', diag: '/diag', turns: '/diag?tab=turns', character: '/character', settings: '/settings',
} as const;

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
  childFailed: boolean;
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

export function processStatus(configFailed: boolean, agentd: ChildState, avatar: ChildState, shown: ChildState[]):
  Pick<MenuBarStatus, 'agentdConnected' | 'childFailed' | 'restarting'> {
  return {
    agentdConnected: agentd.kind === 'running',
    childFailed: configFailed || shown.some((s) => childLevel(s) === 'failed'),
    // The renderer stops on purpose with nothing to draw or when turned off.
    restarting: childLevel(agentd) === 'recovering' || (avatar.kind !== 'stopped' && childLevel(avatar) === 'recovering'),
  };
}

export type MenuBarIconState = 'normal' | 'pendingApproval' | 'recording' | 'error' | 'restarting' | 'hidden' | 'switching'
  | 'observationPaused' | 'meetingMode' | 'clickThroughAll' | 'quiet';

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
