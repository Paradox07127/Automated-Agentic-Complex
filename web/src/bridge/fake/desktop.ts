import type { PendingItem } from '../../domain';
import type { DesktopInboxResponse, DesktopPresenceResponse } from '../agentd-routes.generated';
import type { WatchState } from '../../../../protocol/ui-bridge/desktop.mts';
import type { CmdMode, DesktopAnchor, DesktopCommand, DesktopPanel, DesktopState, AgenticComplexBridge, RuntimeSnapshot, StreamEvent, Unsubscribe } from '../protocol';
import { PENDING, PRESENCE_ROLE } from '../../mock/fixtures';
import { demoPlugins } from '../../mock/settings';
import { atS, NOW } from '../../mock/fixtures/clock';
import { S_5E10 } from '../../mock/fixtures/ids';
import type { MockRoute } from '../../mock/types';
import { pluginState } from '../../shell/plugins';
import { pageAsks } from '../../ui/pageQuery';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { FRAMINGS } from '../../../../protocol/ui-bridge/desktop.mts';

const HASH_PANELS: Record<string, DesktopPanel> = { '/cmd': 'cmd', '/console': 'console', '/bubble': 'bubble', '/chip': 'chip', '/dock': 'dock', '/mood': 'mood' };

/** The desktop panel the hash path names: `#/cmd`, `#/console`, `#/bubble`, `#/chip`, `#/dock`, `#/mood`; null on any other page, which native gives no anchor. */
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
  if (pageAsks('inbox', 'state') === 'letter')
    recent = [{ id: 'letter-2026', text: '生日快乐，管理员', at: atS(14, 32), session_id: null, unread: true,
      letter: '今天是你的生日。\n\n这一年里，有三件事我记得很清楚：你改到半夜的那份方案、下雨天一起看完的电影，还有你说想学做饭、最后点了外卖的那个晚上。\n\n蛋糕我画了一个给你，不能吃，但不会化。\n\n祀' }, ...recent];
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

const THOUGHTS: Record<string, { line_id: string; text_delta: string; offer?: string; reply?: string; sticker?: string; reason?: { code: string } | null }> = {
  thought: { line_id: 'd-bubble-thought', text_delta: '测试又红了，像是同一个超时。', offer: '帮我看看', reply: '好，帮我看看报错' },
  passage: { line_id: 'd-bubble-passage', text_delta: '那份日志我看完了，'.repeat(14) },
  sticker: { line_id: 'd-bubble-sticker', text_delta: '不客气。', sticker: 'wave', reason: null },
};

/** `demo=thought`: her thought with an offer, for the bubble; `demo=passage`: one longer than the bubble holds; `demo=sticker`: a reply with a sticker. */
export function demoThought(demo: string | null): StreamEvent | null {
  const thought = hashPanel() === 'bubble' && THOUGHTS[demo ?? ''];
  if (!thought) return null;
  const reason = thought.reason === undefined ? { code: 'thought' } : thought.reason;
  return { event: 'line', id: null, data: JSON.stringify({ ...thought, final: true, cancelled: false, error: null, lane: 'character', reason, ...(reason ? { conversation_id: 'thoughts' } : {}) }) };
}

/**
 * She stands settled at the right of one screen; the bubble and her hover buttons sit on her left, the command layer
 * and the stack cards' page under her.
 */
function fakeAnchor(panel: DesktopPanel): DesktopAnchor {
  const room = { width: 456, height: 820 };
  const side = panel === 'console' ? 'status' : panel === 'cmd' ? 'below' : 'left';
  return { panel, state: 'settled', side, docked: null, toHead: { dx: 220, dy: -36 }, room };
}

/**
 * `window.onAnchor` and `desktop.*` over demo data; `mode=` picks what the cmd page opens, and the console page opens itself.
 * `plugins=` sets its plug-ins as for settings; `framing=` how she is shown; `dock=closed` closes her hover buttons, open on the right by default.
 */
export function createFakeDesktop(
  query: () => URLSearchParams,
  runtime: () => RuntimeSnapshot,
  roster: () => NonNullable<DesktopState['character']>[],
  watch: () => WatchState,
): { publish(): void; onAnchor: AgenticComplexBridge['window']['onAnchor']; desktop: AgenticComplexBridge['desktop'] } {
  const state = (): DesktopState => {
    const r = runtime(), id = r.character.current;
    return {
      hidden: r.visibility.hidden, gpuLoad: r.avatar.gpu_load, tts: r.tts.state,
      character: roster().find((c) => c.id === id) ?? null,
      freeRoam: false,
      framing: FRAMINGS.find((f) => f === query().get('framing')) ?? 'full',
      quiet: false,
      quietUntil: null,
      dock: { open: query().get('dock') !== 'closed', over: query().get('dock') !== 'away', side: 'right', compact: false },
      characters: roster().map((c) => ({ id: c.id, name: c.name })),
      hotkeys: { hk_quick: 'control+option+space', hk_ptt: 'right_option', hk_look: 'control+option+l', hk_hide: 'control+option+h', hk_pass: 'control+option+p', hk_wheel: 'control+option+r',
        hk_page_chat: 'command+2', hk_page_tasks: 'command+5', hk_page_memory: 'command+3', hk_page_features: 'command+6' },
      pips: { voice: 'on' },
      plugins: PLUGINS.filter((p) => pluginState(demoPlugins(query().get('plugins')))[p.id]).map((p) => p.id),
      capture: true,
      garments: true,
      waiting: presence().pending.waiting,
      unread: null,
      watch: watch(),
    };
  };
  // The shape of agentd's `/desktop/presence` (desktop_presence.py `snapshot`): epoch seconds, at most 3 rows per list.
  const presence = (): DesktopPresenceResponse => {
    // `demo=chip-run`: the status chip (`#/chip`) over all that can go on at once, with nothing pending.
    const running = query().get('demo') === 'chip-run';
    // `mood=low&why=failed`: she is idle, in that mood, which that brought about.
    const mood = query().get('mood');
    const why = query().get('why') as DesktopPresenceResponse['role']['body']['mood_why'];
    const of = <K extends PendingItem['kind']>(kind: K) =>
      (running ? [] : PENDING.filter((p): p is Extract<PendingItem, { kind: K }> => p.kind === kind)).sort((a, b) => b.since - a.since);
    const row = ({ title }: { title: string }) => ({ title });
    const questions = of('question');
    const approvals = of('approval');
    const pending: DesktopPresenceResponse['pending'] = {
      questions: questions.slice(0, 3).map(row),
      approvals: approvals.slice(0, 3).map(row),
      reminders: [],
      questions_more: Math.max(0, questions.length - 3),
      approvals_more: Math.max(0, approvals.length - 3),
      waiting: questions.length + approvals.length,
    };
    return {
      sampled_at: NOW / 1000,
      role: { ...PRESENCE_ROLE, ...(mood && { state: 'idle' }), since: PRESENCE_ROLE.since / 1000, background: running ? [{ run_id: 'demo-background', title: '整理本周提交，写成给老板看的周报，再附上各项目的进度', tool: null }] : [], failed: [], body: { activity: null, mood: mood ?? 'normal', mood_why: why } },
      agents: running ? [{ agent: 'claude', sessions: 2, titles: ['修复登录页的跳转'], session_id: S_5E10 }, { agent: 'codex', sessions: 1, titles: [], session_id: null }] : [],
      tasks: running ? ['brief', 'capture', 'check', 'habits', 'letter', 'memory', 'motion', 'screen_log', 'thought'] : [],
      sessions: [],
      pending,
      focus: null, dailies: [],
      voice: { muted: false }, pilot: null, answering: null, answering_id: null,
    };
  };
  const listeners = new Set<(s: DesktopState) => void>();
  const commands = new Set<(c: DesktopCommand) => void>();
  let opened = false;
  let heard = (_: string) => {};
  return {
    publish: () => listeners.forEach((cb) => cb(state())),
    onAnchor: (cb) => {
      const panel = hashPanel();
      return panel === null ? () => {} : once(() => fakeAnchor(panel), cb);
    },
    desktop: {
      onState: (cb) => {
        listeners.add(cb);
        const off = once(state, cb);
        return () => { listeners.delete(cb); off(); };
      },
      onPresence: (cb) => once(presence, cb),
      onCommand: (cb) => {
        const panel = hashPanel();
        const mode = (query().get('mode') ?? 'ring') as CmdMode;
        // The console page has its own channel and gets only its own opening command.
        if (panel === 'console') return once(() => ({ kind: 'openConsole', id: 1 }) as const, cb);
        // The bubble page takes only 快速输入's opening command.
        if (panel !== 'cmd' && !(panel === 'bubble' && mode === 'input')) return () => {};
        commands.add(cb);
        // Native does not replay commands (DesktopPushSource replay: false): one opening command, to the pages there are.
        if (!opened) {
          opened = true;
          const cmd: DesktopCommand = mode === 'input' ? { kind: 'open', mode, inputId: crypto.randomUUID() } : { kind: 'open', mode, id: 1 };
          queueMicrotask(() => commands.forEach((c) => c(cmd)));
        }
        return () => void commands.delete(cb);
      },
      say: async (r) => (r.text.trim() ? { ok: true } : { ok: false, reason: 'rejected' }),
      dictate: async (phase) => {
        if (phase === 'down') return new Promise((resolve) => (heard = resolve));
        heard('明天下午三点开会');
        return '';
      },
      drop: async (_, opens) => opens,
      notice: () => {},
      // `quickInput` sends 快速输入's opening to the subscribed pages, with the drop scope its `arg` names first, as native does.
      action: async (name, arg) => {
        if (name !== 'quickInput') return;
        const scope = arg ? (JSON.parse(arg) as { scopeId: string; files: number }) : null;
        const inputId = crypto.randomUUID();
        commands.forEach((cb) => {
          if (scope) cb({ kind: 'scope', ...scope });
          cb({ kind: 'open', mode: 'input', inputId });
        });
      },
    },
  };
}
