import type { AgentdHeaders, AgentdResponse, BridgeError, HttpMethod } from '../protocol';
import { matchPath } from '../agentd';
import type { MockRoute } from '../../mock/types';
import { agentdError } from '../../../../protocol/ui-bridge/shell.mts';
import { hashQuery } from '../../ui/pageQuery';

const SNAPSHOT = { '/agent/snapshot': { interactions: { requests: [] }, tasks: { tasks: [] }, personal_tasks: { tasks: [], next_cursor: null }, deliveries: { deliveries: [], next_cursor: null }, commitments: { commitments: [] }, approvals: { approvals: [] } } };
const CONVERSATIONS = { '/conversations': { conversations: [], busy: false, character: '' } };
/** By page: the reads that `?state=loading` leaves without an answer, with what `?state=empty` answers; null: as ever. */
const PAGE_READS: Record<string, Record<string, object | null>> = {
  home: { ...SNAPSHOT, '/memory': null, '/diag/state': null },
  overview: { ...SNAPSHOT, ...CONVERSATIONS, '/brief/day': null, '/brief/range': null, '/memory/sessions': null },
  chat: CONVERSATIONS,
  tasks: {
    '/agent/tasks': { tasks: [], next_cursor: null }, '/agent/deliveries': { deliveries: [], next_cursor: null }, '/tasks': { tasks: [] }, '/agent/runs': { runs: [] }, '/sessions': { sessions: [] },
    '/approvals': { approvals: [] }, '/agent/interactions': { requests: [] }, '/schedules': { schedules: [] }, '/commitments': { commitments: [] },
  },
  diag: { ...SNAPSHOT, '/diag/state': null, '/trace/turns': { turns: [] } },
  memory: { '/memory': { paused: false, facts: [], counts: { asserted_by_user: 0, observed_context: 0, inferred_hypothesis: 0, confirmed_by_user: 0 } }, '/memory/runs': { runs: [], paused: null }, '/memory/projects': { projects: [] } },
};

function reply<T>(status: number, body: unknown, error?: BridgeError): AgentdResponse<T> {
  const e = error ?? (status >= 200 && status < 300 ? undefined : agentdError(status, body));
  return { status, body: (body ?? null) as T | null, ...(e ? { error: e } : {}) };
}

/** Dispatches by method + path like agentd: unknown route 404, a missing body read as `{}`; later routes win over earlier ones with the same pattern. `/state` names `character()` when given. A repeated Idempotency-Key gets its first reply. */
export function createDispatcher(routes: MockRoute[], character?: () => string) {
  const receipts = new Map<string, AgentdResponse<unknown>>();
  return async function request<T>(method: HttpMethod, fullPath: string, body?: unknown, headers?: AgentdHeaders): Promise<AgentdResponse<T>> {
    const key = headers?.['Idempotency-Key'];
    const seen = key === undefined ? undefined : receipts.get(key);
    if (seen) return seen as AgentdResponse<T>;
    const out = await dispatch<T>(method, fullPath, body);
    if (key !== undefined) receipts.set(key, out);
    return out;
  };

  async function dispatch<T>(method: HttpMethod, fullPath: string, body?: unknown): Promise<AgentdResponse<T>> {
    const [path = '', qs = ''] = fullPath.split('?');
    for (let i = routes.length - 1; i >= 0; i--) {
      const r = routes[i];
      if (!r || r.method !== method) continue;
      const params = matchPath(r.path, path);
      if (!params) continue;
      const state = method === 'GET' ? hashQuery().get('state') : null;
      const empty = state && PAGE_READS[/^#\/([^?]*)/.exec(location.hash)?.[1] ?? '']?.[path];
      if (state === 'loading' && empty !== undefined) return new Promise<never>(() => {});
      if (state === 'empty' && empty) return reply<T>(200, empty);
      const res = await r.handler({ method, path, params, query: new URLSearchParams(qs), body: body ?? {} });
      const out = reply<T>(res.status, res.body, res.error);
      return character && method === 'GET' && path === '/state' && out.body ? { ...out, body: { ...out.body, character: character() } } : out;
    }
    return reply(404, { error: 'not_found' });
  }
}
