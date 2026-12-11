// Task board: one card per role task or coding session of today, from the task view.
import { formatDuration, localMidnight, type Task } from '../../domain';
import i18next from '../../i18n';
import { pendingOf, type TasksView } from './model';

/** The session uuid ledger session ids and display sessions (`claude:<uuid>`) end with. */
export const uuidOf = (id: string | null | undefined): string | null => id?.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)?.[0] ?? null;

export type CardTool = 'claude' | 'codex' | 'role';
export type CardStatus = 'wait' | 'err' | 'tool' | 'think' | 'idle' | 'done';

export interface BoardCard {
  /** The task row behind the card. */
  taskId: string;
  tool: CardTool;
  status: CardStatus;
  stateText: string;
  first: number;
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

/** Cards of the task rows active today; `_board` stays an empty slot for the callers that still pass it. */
export function buildCards(view: TasksView, _board: undefined, now: number): BoardCard[] {
  const today = localMidnight(now);
  const out: BoardCard[] = [];
  for (const t of view.tasks) {
    const st = statusOf(t, view);
    const live = !['done', 'err'].includes(st.status);
    const last = live ? null : (t.ended_at ?? t.updated_at);
    if ((last ?? now) < today) continue;
    out.push({
      taskId: t.id,
      tool: toolOf(t),
      status: st.status,
      stateText: st.status === 'idle' ? i18next.t('tasks:board.idleFor', { time: formatDuration(now - (st.since ?? t.updated_at)) }) : st.text,
      first: t.started_at ?? t.created_at,
    });
  }
  return out;
}

const ORDER: Record<CardStatus, number> = { wait: 0, err: 1, tool: 2, think: 3, idle: 4, done: 5 };

/** Waiting and failed first, then running, idle and finished; newest first within each. */
export const sortCards = (cards: readonly BoardCard[]) => [...cards].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.first - a.first);
