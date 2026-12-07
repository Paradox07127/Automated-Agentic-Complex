// Task board: one card per role task or coding session of today, from the task view and `/day/segments`.
import { useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import { dayKey, formatDuration, localMidnight, secToMs, secToMsOrNull, type Task } from '../../domain';
import i18next from '../../i18n';
import { pendingOf, type TasksView } from './model';

/** day_summary.py ledger session row (epoch seconds). */
interface WireDaySession {
  session_id: string;
  started_at: number | null;
  ended_at: number | null;
  last_gate: { at: number | null; passed: boolean } | null;
  guard_blocks: number;
}

/** day_summary.py own session row (epoch seconds). */
interface WireDayOwn {
  session_id: string;
  title: string | null;
  state: string;
  last_line: string | null;
  started_at: number;
  updated_at: number;
  task_id: string | null;
}

/** GET /day/segments?date= → {date, projects}. */
interface WireDaySegments {
  date: string;
  projects: Array<{ project: string; name: string | null; sessions: WireDaySession[]; own: WireDayOwn[] }>;
}

export interface DaySession {
  key: string;
  /** From a `claude:` / `codex:` session id; null for a bare uuid. */
  tool: 'claude' | 'codex' | null;
  dir: string | null;
  start: number | null;
  end: number | null;
  gate: { at: number; passed: boolean } | null;
  blocks: number;
}

export interface BoardData {
  sessions: DaySession[];
}

/** The session uuid ledger session ids and display sessions (`claude:<uuid>`) end with. */
export const uuidOf = (id: string | null | undefined): string | null => id?.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)?.[0] ?? null;

/** Today's ledger sessions; a failed read leaves them empty (the cards still come from the task view). */
export async function loadBoard(now: number): Promise<BoardData> {
  const [day] = await Promise.allSettled([get<WireDaySegments>(`/day/segments?date=${dayKey(now)}`)]);
  const sessions =
    day.status === 'fulfilled'
      ? day.value.projects.flatMap((p) =>
          p.sessions.map((s) => ({
            key: uuidOf(s.session_id) ?? s.session_id,
            tool: s.session_id.startsWith('codex:') ? ('codex' as const) : s.session_id.startsWith('claude:') ? ('claude' as const) : null,
            dir: p.name,
            start: secToMsOrNull(s.started_at),
            end: secToMsOrNull(s.ended_at),
            gate: s.last_gate?.at != null ? { at: secToMs(s.last_gate.at), passed: s.last_gate.passed } : null,
            blocks: s.guard_blocks,
          })),
        )
      : [];
  return { sessions };
}

export function useBoard(now: number, enabled: boolean) {
  return useQuery({ queryKey: ['tasks-board', dayKey(now)], queryFn: () => loadBoard(now), enabled, staleTime: 30_000 });
}

export type CardTool = 'claude' | 'codex' | 'role';
export type CardStatus = 'wait' | 'err' | 'tool' | 'think' | 'idle' | 'done';

export const TOOL_LABEL: Record<CardTool, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  get role() {
    return i18next.t('tasks:rows.roleTask');
  },
};

export interface BoardCard {
  id: string;
  /** The task row behind the card, null for a session only the ledger knows. */
  taskId: string | null;
  tool: CardTool;
  title: string;
  dir: string | null;
  status: CardStatus;
  stateText: string;
  first: number;
  /** Null while the card is live. */
  last: number | null;
  lastReply: string | null;
  goalId: string | null;
  /** Since when the current wait or idle state holds, when known. */
  since: number | null;
  gate: DaySession['gate'];
  stopped: boolean;
}

const toolOf = (t: Pick<Task, 'source' | 'target' | 'agent'>): CardTool => (t.source === 'role' ? 'role' : /codex/i.test(`${t.target ?? ''} ${t.agent ?? ''}`) ? 'codex' : 'claude');

const WAIT_KEY = { approval: 'common:status.awaitingApproval', question: 'common:status.awaitingAnswer', review: 'tasks:board.awaitingReview' } as const;

/** Which wait the card names when several are open. */
const WAIT_RANK = { approval: 0, review: 1, question: 2 } as const;

function statusOf(t: Task, view: TasksView): { status: CardStatus; text: string; since: number | null } {
  const eff = view.effective[t.id];
  const ses = view.sessions.find((s) => s.task_id === t.id);
  if (eff === 'waiting') {
    const p = pendingOf(view, t.id);
    const first = [...p].sort((a, b) => WAIT_RANK[a.kind] - WAIT_RANK[b.kind])[0];
    return { status: 'wait', text: i18next.t(first ? WAIT_KEY[first.kind] : 'common:status.pending'), since: p.length > 0 ? Math.min(...p.map((x) => x.since)) : null };
  }
  if (eff === 'failed') return { status: 'err', text: i18next.t('tasks:steps.failed'), since: null };
  if (eff === 'done') return { status: 'done', text: i18next.t('common:status.completed'), since: null };
  if (eff === 'stopped') return { status: 'done', text: i18next.t('common:status.stopped'), since: null };
  if (eff === 'idle') return { status: 'idle', text: i18next.t('common:status.idle'), since: ses?.since ?? null };
  const run = view.activeRuns[t.id];
  if (run?.state === 'thinking' || ses?.state === 'thinking') return { status: 'think', text: i18next.t('common:status.thinking'), since: null };
  return { status: 'tool', text: run?.tool ? i18next.t('tasks:board.toolRunning', { tool: run.tool }) : i18next.t('common:status.inProgress'), since: null };
}

/** Cards active today: every task row, then ledger sessions no row covers. */
export function buildCards(view: TasksView, board: BoardData | undefined, now: number): BoardCard[] {
  const today = localMidnight(now);
  const sessions = board?.sessions ?? [];
  const used = new Set<string>();
  const out: BoardCard[] = [];
  for (const t of view.tasks) {
    const own = view.sessions.find((s) => s.task_id === t.id);
    const key = uuidOf(t.id) ?? uuidOf(own?.display_session);
    const day = key ? sessions.find((s) => s.key === key) : undefined;
    if (key) used.add(key);
    const st = statusOf(t, view);
    const live = !['done', 'err'].includes(st.status);
    const first = Math.min(t.started_at ?? t.created_at, day?.start ?? Number.POSITIVE_INFINITY);
    const last = live ? null : (t.ended_at ?? day?.end ?? t.updated_at);
    if ((last ?? now) < today) continue;
    out.push({
      id: t.id,
      taskId: t.id,
      tool: toolOf(t),
      title: t.title,
      dir: t.source === 'role' ? null : (t.cwd ?? own?.cwd ?? day?.dir ?? null),
      ...st,
      stateText: st.status === 'idle' ? i18next.t('tasks:board.idleFor', { time: formatDuration(now - (st.since ?? t.updated_at)) }) : st.text,
      first,
      last,
      lastReply: own?.last_line ?? t.failure?.reason ?? t.summary ?? null,
      goalId: t.goal_id ?? null,
      gate: day?.gate ?? null,
      stopped: view.effective[t.id] === 'stopped',
    });
  }
  for (const s of sessions) {
    if (used.has(s.key) || s.start == null) continue;
    used.add(s.key);
    const ended = s.end != null && now - s.end > 10 * 60_000;
    // A failed gate is the session's own business, not a failure of the session.
    const base = ended ? { status: 'done' as const, stateText: i18next.t('common:status.completed') } : { status: 'tool' as const, stateText: i18next.t('common:status.working') };
    out.push(sessionCard(`ses:${s.key}`, s, base.status, base.stateText, now));
  }
  return out;
}

function sessionCard(id: string, s: DaySession, status: CardStatus, stateText: string, now: number): BoardCard {
  const start = s.start ?? now;
  return {
    id,
    taskId: null,
    tool: s.tool ?? 'claude',
    title: i18next.t('tasks:board.session', { tool: TOOL_LABEL[s.tool ?? 'claude'] }),
    dir: s.dir,
    status,
    stateText,
    first: start,
    last: status === 'done' || status === 'err' ? (s.end ?? now) : null,
    lastReply: null,
    goalId: null,
    since: null,
    gate: s.gate,
    stopped: false,
  };
}

const ORDER: Record<CardStatus, number> = { wait: 0, err: 1, tool: 2, think: 3, idle: 4, done: 5 };

/** Waiting and failed first, then running, idle and finished; newest first within each. */
export const sortCards = (cards: readonly BoardCard[]) => [...cards].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.first - a.first);
