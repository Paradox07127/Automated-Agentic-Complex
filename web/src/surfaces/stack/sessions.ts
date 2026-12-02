// Session stack model: presence session rows and the cards the chat window shows.
import type { StackCard } from './model';

/** desktop_presence.py STATUSES, in the order agentd sorts the rows by. */
export type SessionStatus = 'needs_you' | 'error' | 'done' | 'running' | 'stale';

/** One presence `sessions[]` row; `updatedAt` in epoch ms. */
export interface SessionRow {
  id: string;
  backend: string;
  title: string;
  status: SessionStatus;
  /** A tool runs now; otherwise `tool` and `target` are the last one's. */
  live: boolean;
  /** desktop_presence.py LABELS for its state, e.g. 思考中. */
  activity: string;
  tool: string | null;
  target: string | null;
  updatedAt: number;
  /** Broker approval ids waiting on this session. */
  approvals: string[];
}

const STATUSES = new Set<string>(['needs_you', 'error', 'done', 'running', 'stale']);

const str = (v: unknown) => (typeof v === 'string' ? v : null);

/** The rows of agentd's `/desktop/presence` as native forwards it; `more` is `additional_sessions`. */
export function presenceSessions(raw: unknown): { rows: SessionRow[]; more: number } {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rows = (Array.isArray(p.sessions) ? p.sessions : []).flatMap((s): SessionRow[] => {
    if (!s || typeof s !== 'object') return [];
    const r = s as Record<string, unknown>;
    const id = str(r.id);
    if (!id) return [];
    const status = str(r.status);
    return [
      {
        id,
        backend: str(r.backend) ?? '',
        title: str(r.title) || id,
        status: status && STATUSES.has(status) ? (status as SessionStatus) : 'running',
        live: r.state === 'running_tool',
        activity: str(r.activity) ?? '',
        tool: str(r.tool),
        target: str(r.target),
        updatedAt: typeof r.updated_at === 'number' ? r.updated_at * 1000 : 0,
        approvals: Array.isArray(r.approvals) ? r.approvals.filter((a): a is string => typeof a === 'string') : [],
      },
    ];
  });
  const more = typeof p.additional_sessions === 'number' && p.additional_sessions > 0 ? Math.floor(p.additional_sessions) : 0;
  return { rows, more };
}

/** Cards the chat window shows: every notice but 电脑操作. app/electron stack-source.ts `isChatCard` is the same rule. */
export function isChatCard(c: StackCard): boolean {
  return c.kind === 'notice' && c.variant !== 'computer';
}
