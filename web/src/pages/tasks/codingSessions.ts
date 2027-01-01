// 会话 tab data: the user's own Claude Code and Codex sessions (GET /coding-sessions), one's turn and log, and their list rows.
import { useEffect, useRef } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, seg } from '../../bridge/agentd';
import type { CodingSessionResponse, CodingSessionsResponse } from '../../bridge/agentd-routes.generated';
import { CODING_KEYS } from '../../data/accessReset';
import { AGENT_NAME } from '../../domain';
import i18next from '../../i18n';
import type { IconName } from '../../ui';
import type { ListRow, RowGroup, Shape } from './rows';
import { dayText } from './timed';

export type CodingSession = CodingSessionsResponse['sessions'][number];

export const CODING_LIST_KEY = [CODING_KEYS[0]] as const;
const CODING_KEY = [CODING_KEYS[1]] as const;
/** The id of a session of the user's own, listed or not. */
export const isCodingId = (id: string | null | undefined) => /^(claude|codex):/.test(id ?? '');

export const useCodingSessions = (enabled: boolean) =>
  useQuery({ queryKey: CODING_LIST_KEY, queryFn: () => get<CodingSessionsResponse>('/coding-sessions'), enabled, staleTime: Number.POSITIVE_INFINITY });

/** The newest part of its log, then on request each part before, read again when the list says that the session moved. Nothing of it is kept
 *  once it is no longer shown. */
export function useCodingSession({ id, state, last_activity_at }: CodingSession) {
  const client = useQueryClient();
  const at = `${state} ${last_activity_at}`;
  const read = useRef(at);
  useEffect(() => {
    if (read.current === at) return;
    read.current = at;
    const queryKey = [...CODING_KEY, id];
    // A read on its way may be of an earlier part, which a new read would drop.
    void client.refetchQueries({ queryKey, type: 'active', fetchStatus: 'fetching' }, { cancelRefetch: false }).then(() => client.invalidateQueries({ queryKey }));
  }, [client, id, at]);
  return useInfiniteQuery({
    queryKey: [...CODING_KEY, id],
    queryFn: ({ pageParam }) => get<CodingSessionResponse>(`/coding-sessions/${seg(id)}${pageParam === null ? '' : `?before=${pageParam}`}`),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.earlier,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
}

const GROUPS = [
  { key: 'wait', title: 'tasks:rows.groups.wait', category: 'yours' },
  { key: 'run', title: 'common:status.inProgress', category: 'doing' },
  { key: 'recent', title: 'tasks:coding.recent', category: 'none' },
] as const satisfies ReadonlyArray<{ key: string; title: string; category: ListRow['category'] }>;

const STATE = {
  awaiting_approval: ['wait', 'trkY', 'tasks:board.wait.approval'],
  awaiting_input: ['wait', 'trkY', 'tasks:board.wait.question'],
  running_tool: ['run', 'trk', 'surfaces:presence.state.runningTool'],
  thinking: ['run', 'trk', 'common:status.thinking'],
  compacting: ['run', 'trk', 'surfaces:presence.state.compacting'],
  subagent: ['run', 'trk', 'surfaces:presence.state.subagent'],
  background: ['run', 'trk', 'surfaces:presence.state.background'],
  stale: ['run', 'hatch', 'tasks:coding.stale'],
  error: ['recent', 'forbid', 'common:status.error'],
  done: ['recent', 'ok', 'common:status.completed'],
  idle: ['recent', 'hatch', 'common:status.idle'],
  gone: ['recent', 'hatch', 'tasks:coding.exited'],
  quiet: ['recent', 'hatch', 'tasks:coding.quiet'],
} as const satisfies Record<CodingSession['state'], readonly [(typeof GROUPS)[number]['key'], Shape, string]>;

const ENGINE_ICON: Readonly<Record<string, IconName>> = { claude: 'claudecode', codex: 'codex' };

/** What the list and the detail say of a session; `folder` is null where it already stands for the title. */
export function codingLook(s: CodingSession, now: number) {
  const [group, shape, state] = STATE[s.state];
  const agent = AGENT_NAME[s.agent] ?? s.agent;
  return { group, shape, state: i18next.t(state), agent, title: s.title ?? s.folder ?? agent, folder: s.title === null ? null : s.folder, when: dayText(s.last_activity_at * 1000, now) };
}

/** 等你处理, 进行中, then 最近, the last active first; `q` is looked for in titles and folders. */
export function codingGroups(sessions: readonly CodingSession[], q: string, now: number): RowGroup[] {
  const rows = sessions
    .map((s) => ({ s, look: codingLook(s, now) }))
    .filter(({ s, look }) => `${look.title}\n${s.folder ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  return GROUPS.map(({ key, title, category }) => ({
    key,
    title: i18next.t(title),
    rows: rows.filter(({ look }) => look.group === key).sort((a, b) => (key === 'recent' ? b.s.last_activity_at - a.s.last_activity_at : 0)).map(({ s, look }): ListRow => ({
      id: s.id,
      title: look.title,
      state: look.state,
      sub: [...(look.folder === null ? [] : [look.folder]), look.when],
      shape: look.shape,
      category,
      icon: ENGINE_ICON[s.agent],
    })),
  })).filter((g) => g.rows.length > 0);
}
