import { inboxFeed, type InboxSnapshot, type UnreadItem } from '../../../../protocol/ui-bridge/desktop.mts';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { asObject, errorText } from '../../../../protocol/ui-bridge/values.mts';
import type { ChildState } from './agentd.ts';
import type { AgentdApi } from './c6.ts';
import type { StreamEvent } from './page.ts';

export interface MenuOption { id: string; name: string }

interface MenuAnnouncement { id: string; text: string; time: string; unread: boolean }

export function unreadItem(v: unknown): UnreadItem | null {
  const o = asObject(v);
  return o && (o.kind === 'line' || o.kind === 'thought') && typeof o.id === 'string' && typeof o.text === 'string'
    ? { kind: o.kind, id: o.id, text: o.text,
      ...(o.kind === 'line' && typeof o.conversation_id === 'string' && { conversation_id: o.conversation_id }) } : null;
}

export class Inbox {
  private snapshot: InboxSnapshot = { recent: [], unread: null };
  onChange: (() => void) | null = null;
  private readonly agentd: Pick<AgentdApi, 'json'>;
  private readonly log: (line: string) => void;

  constructor(agentd: Pick<AgentdApi, 'json'>, log: (line: string) => void) {
    this.agentd = agentd;
    this.log = log;
  }

  readonly receive: (e: StreamEvent) => void = inboxFeed(() => this.send('GET', '/desktop/inbox'), (snapshot) => {
    this.snapshot = snapshot;
    this.onChange?.();
  }).receive;

  rows(): MenuAnnouncement[] {
    return this.snapshot.recent.map((x) => ({ id: x.id, text: x.text, time: formatClock(x.at * 1000), unread: x.unread }));
  }

  unread(): { count: number; text: string } | null {
    return this.snapshot.unread;
  }

  open(id: string): string | null {
    void this.send('POST', '/desktop/inbox/read', { id });
    return this.snapshot.recent.find((x) => x.id === id)?.session_id ?? null;
  }

  markAllRead(): void {
    void this.send('POST', '/desktop/inbox/read', { all: true });
  }

  private async send(method: string, path: string, body?: unknown): Promise<Record<string, unknown> | null> {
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
  avatarHidden: boolean;
  avatarConnected: boolean;
  configError: string | null;
  devMode: boolean;
}

export const MENU_STATE_DEFAULTS: MenuState = {
  recent: [],
  characters: [], currentCharacter: null, characterSwitching: false, avatarHidden: false, avatarConnected: false,
  configError: null, devMode: false,
};

export const MENU_ROUTES = {
  home: '/home', conversation: '/chat', diag: '/diag', turns: '/diag?tab=turns', character: '/character', settings: '/settings', inbox: '/inbox',
  update: '/settings?group=about&item=update&focus=set-update',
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
  clickThroughAll: boolean;
  quiet: boolean;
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
  | 'clickThroughAll' | 'quiet';

export function iconState(s: MenuBarStatus): MenuBarIconState {
  if (s.recording) return 'recording';
  if (s.childFailed) return 'error';
  if (!s.agentdConnected) return s.restarting ? 'restarting' : 'error';
  if (s.pendingApprovals > 0) return 'pendingApproval';
  if (s.restarting) return 'restarting';
  if (s.switching) return 'switching';
  if (s.clickThroughAll) return 'clickThroughAll';
  if (s.quiet) return 'quiet';
  if (s.avatarHidden) return 'hidden';
  return 'normal';
}
