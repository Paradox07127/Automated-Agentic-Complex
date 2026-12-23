import type { PendingItem } from '../../domain';
import type { DesktopInboxResponse, DesktopPresenceResponse } from '../agentd-routes.generated';
import type { CmdMode, DesktopAnchor, DesktopCommand, DesktopPanel, DesktopState, AgenticComplexBridge, Unsubscribe } from '../protocol';
import { CHARACTERS, PENDING, PRESENCE_ROLE, SESSION_PRESENCE, SESSIONS, WIRE_TASK_ROWS } from '../../mock/fixtures';
import { demoPlugins } from '../../mock/settings';
import { atS, NOW } from '../../mock/fixtures/clock';
import type { MockRoute } from '../../mock/types';
import { C1 } from '../../mock/fixtures/ids';
import { pluginState } from '../../shell/plugins';
import { pageAsks } from '../../ui/pageQuery';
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

/** agentd's `/desktop/inbox` routes over three announcements; `publish` puts the list on the feed after a read, as agentd does. */
export function inboxRoutes(publish: (inbox: DesktopInboxResponse) => void): MockRoute[] {
  let recent: DesktopInboxResponse['recent'] = [
    { id: 'announce-37', text: '提醒：下午三点和设计组开会', at: atS(14, 20), session_id: null, unread: true },
    { id: 'announce-36', text: '「整理十月开销」做完了，结果等你看', at: atS(11, 42), session_id: null, unread: true },
    { id: 'announce-35', text: '「晨间简报」已交付', at: atS(8, 30), session_id: null, unread: false },
  ];
  const view = (): DesktopInboxResponse => ({ unread: null, recent: pageAsks('inbox', 'state') === 'empty' ? [] : recent });
  return [
    { method: 'GET', path: '/desktop/inbox', handler: () => (pageAsks('inbox', 'state') === 'error' ? { status: 503, body: { error: 'unavailable' } } : { status: 200, body: view() }) },
    { method: 'POST', path: '/desktop/inbox/unread', handler: () => ({ status: 200, body: view() }) },
    { method: 'POST', path: '/desktop/inbox/read', handler: ({ body }) => {
      const { id } = body as { id?: string };
      recent = recent.map((m) => (id === undefined || m.id === id ? { ...m, unread: false } : m));
      publish(view());
      return { status: 200, body: { session_id: null } };
    } },
  ];
}

/** `demo=thought`: her thought with an offer, for the bubble. */
const THOUGHT: DesktopPresenceResponse['thought'] = { id: 'd-bubble-thought', text: '测试又红了，像是同一个超时。', offer: '帮我看看', reply: '好，帮我看看报错', reason: 'error', at: 0, session_id: null };

/**
 * She stands settled at the right of one screen; the bubble and her hover buttons sit on her left, the command layer
 * and the stack cards' page under her.
 * `demo=hidden` docks every panel for that reason.
 */
function fakeAnchor(panel: DesktopPanel, demo: string | null): DesktopAnchor {
  const room = { width: 456, height: 820 };
  if (demo === 'hidden') return { panel, state: 'docked', side: panel === 'bubble' ? 'menubar' : 'corner', docked: 'hidden', far: true, toHead: null, room };
  const side = panel === 'console' ? 'status' : panel === 'cmd' ? 'below' : 'left';
  return { panel, state: 'settled', side, docked: null, far: false, toHead: { dx: 220, dy: -36 }, room };
}

/**
 * `window.onAnchor` and `desktop.*` over demo data; `mode=` picks what the cmd page opens, and the console page opens itself.
 * `plugins=` sets its plug-ins as for settings, `demo=empty` leaves presence with no sessions
 * or pending items; `dock=closed` closes her hover buttons, open on the right by default; `demo=quiet` turns quiet on.
 */
export function createFakeDesktop(
  query: () => URLSearchParams,
): { onAnchor: AgenticComplexBridge['window']['onAnchor']; desktop: AgenticComplexBridge['desktop'] } {
  const demo = () => query().get('demo');
  const state = (): DesktopState => {
    return {
      freeRoam: false,
      quietUntil: demo() === 'quiet' ? Date.now() + 45 * 60_000 : null,
      dock: { open: query().get('dock') !== 'closed', side: 'right', compact: false },
      characters: CHARACTERS.map((c) => ({ id: c.id, name: c.name })),
      screens: [{ id: '1', name: '内建显示器', current: true }, { id: '2', name: 'LG HDR 4K', current: false }],
      hotkeys: { hk_quick: '⌃⌥Space', hk_ptt: '右⌥', hk_look: '⌃⌥L', hk_hide: '⌃⌥H', hk_pass: '⌃⌥P', hk_wheel: '⌃⌥R' },
      pips: { voice: 'on' },
      plugins: PLUGINS.filter((p) => pluginState(demoPlugins(query().get('plugins')))[p.id]).map((p) => p.id),
      capture: true,
      unread: null,
    };
  };
  // The shape of agentd's `/desktop/presence` (desktop_presence.py `snapshot`): epoch seconds, at most 3 rows per list.
  const presence = () => {
    // `demo=chip-run`: the status chip (`#/chip`) over her run, with nothing pending.
    const running = demo() === 'chip-run';
    const empty = demo() === 'empty' || running;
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
      questions: questions.slice(0, 3).map(row),
      approvals: approvals.slice(0, 3).map(row),
      tasks: jobs.slice(0, 3).map((t) => ({ id: t.job_id ?? '', generation: t.generation, title: t.title, since: t.created_at, state: t.state })),
      results: results.slice(0, 3).map((p) => ({ ...row(p), id: p.delivery_id, revision: p.revision, state: 'presented', canonical_task_id: p.task_id })),
      reminders: [],
      questions_more: Math.max(0, questions.length - 3),
      approvals_more: Math.max(0, approvals.length - 3),
      tasks_more: Math.max(0, jobs.length - 3),
      results_more: Math.max(0, results.length - 3),
      reminders_more: 0,
      observed_waiting: 0,
    };
    return {
      sampled_at: NOW / 1000,
      character_id: CHARACTERS.find((c) => c.active)?.id ?? null,
      role: empty && !running ? {
        state: 'idle', activity: '空闲', doing: '空闲', intention: null, backend: null, mood: null, background_runs: 0, background: [],
        body: { activity: 'idle', mood: 'normal' },
      } : {
        ...PRESENCE_ROLE, since: PRESENCE_ROLE.since / 1000, doing: PRESENCE_ROLE.activity,
        intention: '我在处理任务所需的资料和操作。', backend: 'codex', mood: null,
        conversation_id: C1, generation: 1, outcome: null, additional_runs: 0, background_runs: 0, background: [],
        body: { activity: 'think', mood: 'normal' },
      },
      sessions: sessions.slice(0, 3).map((s) => ({
        id: s.id, backend: s.target, title: s.title, state: s.state, updated_at: s.since / 1000, tool: null, target: null, approvals: [], ...SESSION_PRESENCE[s.id]!, started_at: null, own_app: false,
      })),
      pending,
      ritual: null,
      agent: { state: 'working', since: PRESENCE_ROLE.since / 1000, count: 1 },
      focus: null,
      proactive_speech: true,
      thought: demo() === 'thought' ? THOUGHT : null,
      voice: { state: 'off', muted: false },
      observation: { paused: false, active: false },
    };
  };
  const commands = new Set<(c: DesktopCommand) => void>();
  let opened = false;
  let heard = (_: string) => {};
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
          queueMicrotask(() => commands.forEach((c) => c({ kind: 'open', mode })));
        }
        return () => void commands.delete(cb);
      },
      // `demo=agentdoff`: agentd is gone, so nothing is sent.
      say: async (r) => {
        if (!r.text.trim()) return { ok: false, reason: 'rejected' };
        return demo() === 'agentdoff' ? { ok: false, reason: 'agentd' } : { ok: true };
      },
      dictate: async (phase) => {
        if (phase === 'start') return new Promise((resolve) => (heard = resolve));
        heard('明天下午三点开会');
        return '';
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
