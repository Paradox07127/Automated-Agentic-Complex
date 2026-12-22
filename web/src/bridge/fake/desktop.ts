import type { PendingItem } from '../../domain';
import type { DesktopInboxResponse, DesktopPresenceResponse } from '../agentd-routes.generated';
import type { CmdMode, DesktopAnchor, DesktopCommand, DesktopPanel, DesktopState, DockReason, AgenticComplexBridge, ProcessState, Unsubscribe } from '../protocol';
import { CHARACTERS, PENDING, PRESENCE_ROLE, SESSION_PRESENCE, SESSIONS, WIRE_TASK_ROWS } from '../../mock/fixtures';
import { demoPlugins } from '../../mock/settings';
import { stackSessions } from '../../mock/stack';
import { atS, NOW } from '../../mock/fixtures/clock';
import type { MockRoute } from '../../mock/types';
import { C1 } from '../../mock/fixtures/ids';
import { pluginState } from '../../shell/plugins';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';

const HASH_PANELS: Record<string, DesktopPanel> = { '/cmd': 'cmd', '/console': 'console', '/bubble': 'bubble', '/chip': 'chip', '/dock': 'dock' };

/** The desktop panel the hash path names: `#/cmd`, `#/console`, `#/bubble`, `#/chip`, `#/dock`; null on any other page, which native gives no anchor. */
function hashPanel(): DesktopPanel | null {
  const path = (globalThis.location?.hash ?? '').replace(/^#/, '').split('?')[0];
  return HASH_PANELS[path ?? ''] ?? null;
}

/** Hands `value` to `cb` once, after the subscriber has returned. */
function once<T>(value: () => T, cb: (v: T) => void): Unsubscribe {
  let live = true;
  queueMicrotask(() => live && cb(value()));
  return () => void (live = false);
}

/** 最近消息 as agentd keeps it, newest first. */
const RECENT: DesktopInboxResponse['recent'] = [
  { id: 'announce-41', text: '「周报草稿」已交付，在任务里看', at: atS(14, 1), session_id: null, unread: true },
  { id: 'announce-40', text: '智能体会话 fix-login 已完成 │ 3 项测试未通过', at: atS(13, 47), session_id: null, unread: true },
  { id: 'announce-38', text: '提醒：15:00 和设计组过评审', at: atS(13, 30), session_id: null, unread: true },
  { id: 'announce-35', text: '「晨间简报」已交付', at: atS(8, 30), session_id: null, unread: false },
];

/** agentd's `/desktop/inbox` routes: `demo=console-unread` has three unread announcements and a read one, otherwise only the read one. */
export function inboxRoutes(query: () => URLSearchParams): MockRoute[] {
  const inbox = (): DesktopInboxResponse => ({ unread: null, recent: query().get('demo') === 'console-unread' ? RECENT : RECENT.filter((r) => !r.unread) });
  return [
    { method: 'GET', path: '/desktop/inbox', handler: () => ({ status: 200, body: inbox() }) },
    { method: 'POST', path: '/desktop/inbox/unread', handler: () => ({ status: 200, body: inbox() }) },
    { method: 'POST', path: '/desktop/inbox/read', handler: () => ({ status: 200, body: { session_id: null } }) },
  ];
}

const DOCK_REASONS: DockReason[] =['hidden', 'fullscreen', 'offscreen', 'stale', 'noroom'];

/**
 * She stands settled at the right of one screen; the bubble and her hover buttons sit on her left, the command layer
 * and the stack cards' page under her.
 * `demo=<dock reason>` docks every panel for that reason; `demo=far` leaves the panel dragged away from her.
 */
function fakeAnchor(panel: DesktopPanel, demo: string | null): DesktopAnchor {
  const room = { width: 456, height: 820 };
  const reason = DOCK_REASONS.find((r) => r === demo);
  if (reason) {
    const side = panel === 'bubble' && (reason === 'hidden' || reason === 'fullscreen') ? 'menubar' : 'corner';
    return { panel, state: 'docked', side, docked: reason, far: true, toHead: reason === 'noroom' ? { dx: -560, dy: 340 } : null, room };
  }
  const side = panel === 'console' ? 'status' : panel === 'cmd' ? 'below' : 'left';
  if (demo === 'far') return { panel, state: 'settled', side, docked: null, far: true, toHead: { dx: 380, dy: -150 }, room };
  return { panel, state: 'settled', side, docked: null, far: false, toHead: { dx: 220, dy: -36 }, room };
}

/**
 * `window.onAnchor` and `desktop.*` over demo data; `mode=` picks what the cmd page opens (`at=x,y` its wheel's centre),
 * and the console page opens itself. Besides the anchor demos,
 * `demo=hidden` and `demo=passthrough` set the desktop state, `plugins=` its plug-ins as for settings, `demo=empty` leaves
 * presence with no sessions or pending items; `dock=left|right|above|split|compact|split-compact|closed` sets her hover
 * buttons, open on the right by default; `demo=quiet` turns quiet on.
 */
export function createFakeDesktop(
  query: () => URLSearchParams,
  pips: { agentd: ProcessState; avatar: ProcessState },
  computerUseActive: () => boolean,
): { onAnchor: AgenticComplexBridge['window']['onAnchor']; desktop: AgenticComplexBridge['desktop'] } {
  const demo = () => query().get('demo');
  const state = (): DesktopState => {
    const active = CHARACTERS.find((c) => c.active);
    const live = query().get('live');
    return {
      hidden: demo() === 'hidden',
      clickThroughAll: demo() === 'passthrough',
      freeRoam: false,
      quietUntil: demo() === 'quiet' ? Date.now() + 45 * 60_000 : null,
      hiddenUntil: demo() === 'hidden' ? Date.now() + 30 * 60_000 : null,
      dock: {
        // The status column's shots show it beside her, so her hover buttons are closed.
        open: query().get('dock') !== 'closed' && !['busy', 'troubled', 'ritual', 'many'].includes(demo() ?? ''),
        side: (['left', 'above', 'split'] as const).find((s) => s === query().get('dock') || `${s}-compact` === query().get('dock')) ?? 'right',
        compact: query().get('dock')?.endsWith('compact') === true,
      },
      character: active ? { id: active.id, name: active.name } : null,
      characters: CHARACTERS.map((c) => ({ id: c.id, name: c.name })),
      screens: [{ id: '1', name: '内建显示器', current: true }, { id: '2', name: 'LG HDR 4K', current: false }],
      hotkeys: { hk_quick: '⌃Space', hk_ptt: '右 ⌥', hk_look: '⌃⌥L', hk_hide: '⌃⌥H', hk_pass: '⌃⌥P', hk_wheel: '⌃⌥R' },
      pips: { ...pips, voice: 'on' },
      computerUseActive: computerUseActive(),
      ...(live && { live: { on: true, scope: query().get('scope') === 'desktop' ? 'desktop' : 'window',
        phase: live === 'review' ? 'review' : live === 'waiting' ? 'waiting' : live === 'acting' ? 'acting' : 'sharing',
        receiving: live !== 'waiting', pending: live === 'review' ? 1 : 0, fps: 30, video: false, ended: null,
        voice: query().get('voice') === 'live' } as NonNullable<DesktopState['live']> }),
      plugins: PLUGINS.filter((p) => pluginState(demoPlugins(query().get('plugins')))[p.id]).map((p) => p.id),
      capture: true,
      unread: demo() === 'chip-unread' || demo() === 'many' ? { count: demo() === 'many' ? 3 : 2, text: '构建又红了！我看了下日志，是同一个超时。' } : null,
    };
  };
  // The shape of agentd's `/desktop/presence` (desktop_presence.py `snapshot`): epoch seconds, at most 3 rows per list.
  const presence = () => {
    // `demo=chip-run|chip-done|chip-failed|chip-offline|chip-unread`: the status chip's states (`#/chip`), with nothing pending;
    // `chip-track`: her run with one question waiting, for 任务追踪 (its plan comes on the feed).
    const chip = demo()?.match(/^chip-(run|done|failed|offline|unread|track)$/)?.[1] ?? null;
    if (chip === 'offline') return { offline: true };
    // `demo=busy|troubled|ritual|many`: the status column's shots; many has 2 approvals, 3 unread, a reminder, her thinking, observation and focus.
    const col = (['busy', 'troubled', 'ritual', 'many'] as const).find((d) => d === demo()) ?? null;
    const empty = demo() === 'empty' || chip != null || col != null;
    const sessions = empty ? [] : SESSIONS;
    const of = <K extends PendingItem['kind']>(kind: K) =>
      (empty ? [] : PENDING.filter((p): p is Extract<PendingItem, { kind: K }> => p.kind === kind)).sort((a, b) => b.since - a.since);
    const row = (p: { id: string; generation: number; title: string; since: number }) => ({ id: p.id, generation: p.generation, title: p.title, since: p.since / 1000 });
    // agentd lists the jobs in these states (desktop_presence.py `snapshot`).
    const jobs = empty ? [] : WIRE_TASK_ROWS.filter((t) => t.job_id && ['queued', 'running', 'interrupted', 'needs_review'].includes(t.state)).sort((a, b) => b.created_at - a.created_at);
    const questions = of('question');
    const approvals = of('approval');
    const results = of('review');
    const pending: DesktopPresenceResponse['pending'] = {
      questions: chip === 'track' ? [{ id: 'q-track', generation: 1, title: '周报要按仓库分组吗？', since: NOW / 1000 - 60 }] : questions.slice(0, 3).map(row),
      approvals: col === 'many' ? [1, 2].map((n) => ({ id: `a-many-${n}`, generation: 1, title: `改动 ${n}`, since: NOW / 1000 - n * 60 })) : approvals.slice(0, 3).map(row),
      tasks: jobs.slice(0, 3).map((t) => ({ id: t.job_id ?? '', generation: t.generation, title: t.title, since: t.created_at, state: t.state })),
      results: results.slice(0, 3).map((p) => ({ ...row(p), id: p.delivery_id, revision: p.revision, state: 'presented', canonical_task_id: p.task_id })),
      reminders: col === 'many' ? [{ id: 'r-many', text: '16:00 组会', due_at: NOW / 1000, state: 'due' }] : [],
      questions_more: Math.max(0, questions.length - 3),
      approvals_more: Math.max(0, approvals.length - 3),
      tasks_more: Math.max(0, jobs.length - 3),
      results_more: Math.max(0, results.length - 3),
      reminders_more: 0,
      observed_waiting: 0,
    };
    const stackRows = stackSessions(query());
    const rows = stackRows?.sessions ?? sessions.slice(0, 3).map((s) => ({
      id: s.id, backend: s.target, title: s.title, state: s.state, updated_at: s.since / 1000, tool: null, target: null, approvals: [], ...SESSION_PRESENCE[s.id]!,
    }));
    return {
      sampled_at: NOW / 1000,
      character_id: CHARACTERS.find((c) => c.active)?.id ?? null,
      role: empty && chip !== 'run' && chip !== 'track' && col !== 'busy' && col !== 'many' ? {
        state: 'idle', activity: '空闲', doing: '空闲', intention: null, backend: null, mood: null, background_runs: 0, background: [],
        body: { activity: 'idle', mood: col === 'ritual' ? 'happy' : col === 'troubled' ? 'sad' : 'normal' },
      } : {
        ...PRESENCE_ROLE, since: PRESENCE_ROLE.since / 1000, doing: col === 'busy' ? '正在执行 swift test' : PRESENCE_ROLE.activity,
        intention: '我在处理任务所需的资料和操作。', backend: 'codex', mood: null,
        conversation_id: C1, generation: 1, outcome: null, additional_runs: 0, background_runs: 0, background: [],
        ...(col === 'many' ? { state: 'thinking', activity: '思考中', doing: '思考中' } : {}),
        body: { activity: 'think', mood: 'normal' },
      },
      sessions: rows.map((s) => {
        const target = s.target == null ? null : s.target.trim().split(/\s+/).join(' ');
        return { ...s, target, started_at: null, own_app: false };
      }),
      additional_sessions: stackRows?.additional_sessions ?? Math.max(0, sessions.length - 3),
      pending,
      ritual: col === 'ritual' ? { kind: 'report', since: NOW / 1000 } : null,
      agent: chip === 'done' || chip === 'failed' || col === 'troubled'
        ? { state: col === 'troubled' ? 'failed' : chip, since: NOW / 1000, count: 1 }
        : { state: 'working', since: PRESENCE_ROLE.since / 1000, count: 1 },
      focus: col === 'many' ? { until: NOW / 1000 + 18 * 60, minutes: 25 } : null,
      proactive_speech: true,
      thought: null,
      voice: { state: 'off', muted: query().get('mute') === '1' },
      observation: { paused: false, active: col === 'many' },
    };
  };
  const commands = new Set<(c: DesktopCommand) => void>();
  let opened = false;
  return {
    onAnchor: (cb) => {
      const panel = hashPanel();
      return panel === null ? () => {} : once(() => fakeAnchor(panel, demo()), cb);
    },
    desktop: {
      onState: (cb) => once(state, cb),
      onPresence: (cb) => once(presence, cb),
      onCommand: (cb) => {
        const panel = hashPanel();
        const mode = (query().get('mode') ?? 'ring') as CmdMode;
        // The console page has its own channel and gets only its own opening command.
        if (panel === 'console') return once(() => ({ kind: 'openConsole' }) as const, cb);
        // The bubble page takes only 快速输入's opening command.
        if (panel !== 'cmd' && !(panel === 'bubble' && mode === 'input')) return () => {};
        commands.add(cb);
        // Native does not replay commands (DesktopPushSource replay: false): one opening command, to the pages there are.
        if (!opened) {
          opened = true;
          const at = query().get('at')?.split(',').map(Number);
          const open: DesktopCommand = at?.length === 2 && at.every(Number.isFinite) ? { kind: 'open', mode, at: { x: at[0]!, y: at[1]! } } : { kind: 'open', mode };
          queueMicrotask(() => commands.forEach((c) => c(open)));
        }
        return () => void commands.delete(cb);
      },
      // `demo=agentdoff`: agentd is gone, so nothing is sent.
      say: async (r) => {
        if (!r.text.trim()) return { ok: false, reason: 'rejected' };
        return demo() === 'agentdoff' ? { ok: false, reason: 'agentd' } : { ok: true };
      },
      notice: () => {},
      // `quickInput` sends 快速输入's opening to the subscribed pages, with the drop scope its `arg` names first, as native does.
      action: async (name, arg) => {
        if (name !== 'quickInput') return;
        const scope = arg ? (JSON.parse(arg) as { scopeId: string; files: number }) : null;
        commands.forEach((cb) => {
          if (scope) cb({ kind: 'scope', ...scope });
          cb({ kind: 'open', mode: 'input' });
        });
      },
    },
  };
}
