import type { AgentdHeaders, AgentdResponse, BridgeError, HttpMethod } from '../protocol';
import type { MockRoute } from '../../mock/types';
import { agentdError } from '../../../../protocol/ui-bridge/shell.mts';
import { hashQuery } from '../../ui/pageQuery';

const SNAPSHOT = { '/agent/snapshot': { interactions: { requests: [] }, work: { work: [], next_cursor: null }, timed: { timed: [] }, approvals: { approvals: [] } } };
const CONVERSATIONS = { '/conversations': { conversations: [], busy: false, character: '' } };
/** By page: the reads that `?state=loading` leaves without an answer, with what `?state=empty` answers; null: as ever. */
const PAGE_READS: Record<string, Record<string, object | null>> = {
  home: { ...SNAPSHOT, '/memory': null, '/diag/state': null },
  overview: { ...SNAPSHOT, ...CONVERSATIONS, '/brief/day': null, '/brief/range': null, '/memory/sessions': null },
  chat: CONVERSATIONS,
  tasks: {
    '/work': { work: [], next_cursor: null }, '/sessions': { sessions: [] }, '/coding-sessions': { reading: 'on', sessions: [] },
    '/approvals': { approvals: [] }, '/agent/interactions': { requests: [] }, '/timed': { timed: [] },
  },
  diag: { ...SNAPSHOT, '/diag/state': null, '/trace/turns': { turns: [] } },
  memory: { '/memory': { paused: false, facts: [], counts: { asserted_by_user: 0, observed_context: 0, inferred_hypothesis: 0, confirmed_by_user: 0 } }, '/memory/runs': { runs: [], paused: null }, '/memory/projects': { projects: [] } },
};

function reply<T>(status: number, body: unknown, error?: BridgeError): AgentdResponse<T> {
  const e = error ?? (status >= 200 && status < 300 ? undefined : agentdError(status, body));
  return { status, body: (body ?? null) as T | null, ...(e ? { error: e } : {}) };
}

/** The `:param` values when `path` fits the route template `pattern`, else null. */
function matchPath(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split('/');
  const s = path.split('/');
  if (p.length !== s.length || p.some((seg, i) => !seg.startsWith(':') && seg !== s[i])) return null;
  return Object.fromEntries(p.flatMap((seg, i) => (seg.startsWith(':') ? [[seg.slice(1), decodeURIComponent(s[i] ?? '')]] : [])));
}

/** The POST routes that read an Idempotency-Key. */
const KEYED = ['/say', '/work', '/work/:work_id/send', '/timed', '/sessions', '/agent/scopes'];

/** Dispatches by method + path like agentd: unknown route 404, a missing body read as `{}`; later routes win over earlier ones with the same pattern. On a KEYED route a repeated Idempotency-Key gets the answer of its first request, or 409 with another request. */
export function createDispatcher(routes: MockRoute[]) {
  const receipts = new Map<string, { request: string; answer: Promise<AgentdResponse<unknown>> }>();
  return async function request<T>(method: HttpMethod, fullPath: string, body?: unknown, headers?: AgentdHeaders): Promise<AgentdResponse<T>> {
    const key = headers?.['Idempotency-Key'];
    const [path = ''] = fullPath.split('?', 1);
    if (key === undefined || method !== 'POST' || !KEYED.some((route) => matchPath(route, path))) return dispatch<T>(method, fullPath, body);
    const sent = JSON.stringify([method, fullPath, body]);
    const seen = receipts.get(key);
    if (seen) return seen.request === sent ? ((await seen.answer) as AgentdResponse<T>) : reply(409, { error: 'idempotency_conflict' });
    const answer = dispatch<T>(method, fullPath, body);
    receipts.set(key, { request: sent, answer });
    let status = 0;
    try {
      ({ status } = await answer);
    } finally {
      if (status === 0 || status >= 500) receipts.delete(key);
    }
    return answer;
  };

  async function dispatch<T>(method: HttpMethod, fullPath: string, body?: unknown): Promise<AgentdResponse<T>> {
    const [path = ''] = fullPath.split('?', 1);
    const query = new URLSearchParams(fullPath.slice(path.length));
    for (let i = routes.length - 1; i >= 0; i--) {
      const r = routes[i];
      if (!r || r.method !== method) continue;
      const params = matchPath(r.path, path);
      if (!params) continue;
      const state = method === 'GET' ? hashQuery().get('state') : null;
      const empty = state && PAGE_READS[/^#\/([^?]*)/.exec(location.hash)?.[1] ?? '']?.[path];
      if (state === 'loading' && empty !== undefined) return new Promise<never>(() => {});
      if (state === 'empty' && empty) return reply<T>(200, empty);
      const res = await r.handler({ method, path, params, query, body: body ?? {} });
      return reply<T>(res.status, res.body, res.error);
    }
    return reply(404, { error: 'not_found' });
  }
}
