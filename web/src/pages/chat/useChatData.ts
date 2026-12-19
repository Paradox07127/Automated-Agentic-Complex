import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type AgentdConnection } from '../../bridge';
import { AgentdCallError, get, seg } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { ROSTER_KEY, readRoster } from '../../data/roster';
import { refreshRuntime } from '../../data/runtime';
import { TasksLoadError, type TasksBase } from '../../data/tasksBase';
import { usePlugins } from '../../shell/plugins';
import {
  fromConversation,
  fromDelivery,
  fromInteraction,
  fromRuntimePublic,
  fromTaskRow,
  indexActiveRuns,
  turnsToMessages,
  type Conversation,
  type Message,
  type Plan,
  type StepStatus,
  type WireConversation,
  type WireInteraction,
  type WireLedgerTask,
  type WireRun,
  type WireRunItem,
  type WireRuntimePublic,
  type WireTaskRow,
  type WireTurn,
} from '../../domain';
import { failureText } from '../../domain/errorText';
import i18next from '../../i18n';

export const clock = appNow;

/** Demo query parameters go to the fake bridge only; agentd answers an unknown query with 400. */
export const demoQuery = (on: boolean, q: string) => (on && !window.agenticComplex ? q : '');

/** A failed read: `offline` (or an offline agentd) is a disconnect, anything else says why in words. */
export function loadError(e: unknown, conn: AgentdConnection, what: string): TasksLoadError {
  const code = e instanceof AgentdCallError ? e.code : null;
  if (conn === 'offline' || code === 'offline') return new TasksLoadError('disconnected', i18next.t('chat:load.offline', { what }));
  const f = e instanceof AgentdCallError ? failureText(e) : { text: i18next.t('chat:load.noResponse'), code: null };
  return new TasksLoadError(e instanceof AgentdCallError && e.status === 404 ? 'not_found' : 'other', i18next.t('chat:load.withReason', { what, reason: f.text }), f.code);
}

export interface ConvIndex {
  /** Not archived, pinned first then newest; the active row carries the top-level `busy`. */
  conversations: Conversation[];
  archived: Conversation[];
  /** agentd is running a turn or a line somewhere (control_panel `_busy`). */
  busy: boolean;
  /** agentd reported offline although the bridge still served this data. */
  offline: boolean;
}

/** `GET /conversations?character=`: her conversations; `demo` is a fake-bridge query for a demo list (`&demo=sparse`), empty otherwise. */
export function useConversations(character: string | null, fail: boolean, enabled: boolean, demo = '') {
  return useQuery({
    queryKey: ['chat-convs', character, fail, demo],
    queryFn: async (): Promise<ConvIndex> => {
      const conn = await getBridge().agentd.connection();
      const body = await get<{ conversations: WireConversation[]; busy: boolean }>(`/conversations?character=${encodeURIComponent(character ?? '')}${demoQuery(fail, '&fail=1') || demo}`).catch((e: unknown) => {
        throw loadError(e, conn, i18next.t('chat:load.conversations'));
      });
      const now = clock();
      const rows = body.conversations.map((w) => fromConversation(w, now));
      return {
        conversations: rows.filter((c) => !c.archived).map((c) => (c.active ? { ...c, busy: body.busy } : c)),
        archived: rows.filter((c) => c.archived),
        busy: body.busy,
        offline: conn === 'offline',
      };
    },
    enabled: enabled && character != null,
    staleTime: 5_000,
    refetchOnMount: 'always',
  });
}

interface TurnsPage {
  turns: WireTurn[];
  before: number | null;
}

/** `GET /conversations/{id}/turns`, newest page first; `fetchNextPage` reads the page before the oldest one. */
export function useTurns(id: string | null) {
  const q = useInfiniteQuery({
    queryKey: ['chat-turns', id],
    queryFn: ({ pageParam }) => get<TurnsPage>(`/conversations/${seg(id ?? '')}/turns${pageParam != null ? `?before=${pageParam}` : ''}`),
    initialPageParam: null as number | null,
    getNextPageParam: (last: TurnsPage) => last.before,
    enabled: id != null,
    staleTime: 5_000,
    refetchOnMount: 'always',
  });
  const pages = q.data?.pages ?? [];
  const turns = [...pages].reverse().flatMap((p) => p.turns);
  const messages: Message[] = turnsToMessages(turns);
  const turnIds = new Set(turns.flatMap((t) => (t.turn_id ? [t.turn_id] : [])));
  return { query: q, messages, turnIds };
}

export interface ChatTasks {
  base: TasksBase;
  /** Conversation of every listed run, for requests that name only their run. */
  runConversation: Record<string, string>;
  /** A foreground run (not `bg-`) is running anywhere: agentd answers a new line in a side session. */
  frontRunning: boolean;
  /** The selected conversation's current model run, even when it has no task card. */
  activeTurn?: Pick<WireRun, 'run_id' | 'generation'>;
}

/** Every page of the conversation's `/agent/tasks` (deliveries.py `_page`, at most 100 rows a page). */
async function conversationTasks(conv: string): Promise<WireTaskRow[]> {
  const rows: WireTaskRow[] = [];
  let cursor: string | null = null;
  do {
    const q = new URLSearchParams({ conversation_id: conv, limit: '100', ...(cursor ? { cursor } : {}) });
    const page: { tasks: WireTaskRow[]; next_cursor: string | null } = await get(`/agent/tasks?${q.toString()}`);
    rows.push(...page.tasks);
    cursor = page.next_cursor;
  } while (cursor);
  return rows;
}

/** A foreground line is running; `bg-` jobs and the observation `semantic-` runs (services/semantic.py) have their own sessions. */
export const frontRunning = (runs: ReadonlyArray<{ run_id: string; state: string }>): boolean =>
  runs.some((r) => r.state === 'running' && !r.run_id.startsWith('bg-') && !r.run_id.startsWith('semantic-'));

/**
 * The three reads behind the inline task, its panel and the conversation's requests (`/agent/runs` gives the live run).
 * They are 派发任务与定时任务's: with it off nothing is read, `refetch` included (a query's own refetch reads even while disabled).
 */
export function useChatTasks(conv: string | null, enabled: boolean) {
  const agent = usePlugins().personal_agent;
  const query = useQuery({
    queryKey: ['chat-tasks', conv],
    queryFn: async (): Promise<ChatTasks> => {
      const conn = await getBridge().agentd.connection();
      const [tasks, interactions, runs, ledger] = await Promise.all([
        conversationTasks(conv ?? ''),
        get<{ requests: WireInteraction[] }>('/agent/interactions'),
        get<{ runs: WireRun[] }>('/agent/runs'),
        get<{ tasks: WireLedgerTask[] }>('/tasks'),
      ]).catch((e: unknown) => {
        throw loadError(e, conn, i18next.t('chat:load.tasks'));
      });
      const now = clock();
      const rows = tasks.map((r) => fromTaskRow(r, ledger.tasks.find((t) => t.task_id === r.task_id), runs.runs.find((x) => x.run_id === r.run_id)));
      const activeTurn = runs.runs.find((r) => r.conversation_id === conv && frontRunning([r]));
      return {
        base: {
          tasks: rows,
          deliveries: tasks.flatMap((r) => (r.delivery ? [fromDelivery(r.delivery)] : [])),
          sessions: [],
          approvals: [],
          questions: interactions.requests.map((w) => fromInteraction(w, now)),
          goals: [],
          activeRuns: indexActiveRuns(runs.runs, rows),
          roleMissing: false,
          offline: conn === 'offline',
        },
        runConversation: Object.fromEntries(runs.runs.map((r) => [r.run_id, r.conversation_id])),
        frontRunning: frontRunning(runs.runs),
        ...(activeTurn ? { activeTurn } : {}),
      };
    },
    enabled: enabled && agent && conv != null,
    staleTime: 5_000,
    refetchOnMount: 'always',
    refetchInterval: (query) => (typeof document !== 'undefined' && document.hidden ? false
      : query.state.data?.frontRunning || Object.keys(query.state.data?.base.activeRuns ?? {}).length > 0 ? 30_000 : false),
  });
  return { query, refetch: () => void (agent && query.refetch()) };
}

/** Plan steps as agentd stores and sends them (runtime.py plan(): `{text, status}`, at most 32). */
export const planSteps = (steps: ReadonlyArray<{ text: string; status: string }>): Plan['steps'] =>
  steps.map((s) => ({ text: s.text, status: s.status as StepStatus, since: null }));

export function useRunItems<T = WireRunItem[]>(runId: string | null, select?: (items: WireRunItem[]) => T, running = false) {
  return useQuery({
    queryKey: ['chat-run-items', runId],
    queryFn: async () => (await get<{ items: WireRunItem[] }>(`/agent/runs/${seg(runId ?? '')}/items`)).items,
    enabled: runId != null,
    staleTime: 5_000,
    refetchInterval: () => (typeof document !== 'undefined' && document.hidden ? false : running ? 30_000 : false),
    ...(select ? { select } : {}),
  });
}

function savedPlan(items: WireRunItem[]): Plan | null {
  const item = items.findLast((i) => i.kind === 'plan' && Array.isArray(i.steps));
  // Only the live plan event carries a revision.
  return item ? { revision: 0, steps: planSteps(item.steps as Array<{ text: string; status: string }>), run_id: item.run_id, status: item.status } : null;
}

/** The run's saved plan, when the ledger has a plan item. */
export function usePlanSnapshot(runId: string | null, running = false) {
  return useRunItems(runId, savedPlan, running);
}
export interface ChatRuntime {
  wire: WireRuntimePublic;
  info: ReturnType<typeof fromRuntimePublic>;
}

/** Bounded backoff intervals for an unready runtime (stops after the final step until focus or manual recheck). */
const UNREADY_BACKOFF_MS = [3000, 6000, 15_000, 30_000] as const;

/** `GET /character/runtime`: whether the role can answer, and the kernel chain when it cannot. */
export function useRuntime(loggedOutDemo: boolean, enabled: boolean) {
  const qc = useQueryClient();
  const key = ['chat-runtime', loggedOutDemo];
  const unreadyTries = useRef(0);
  const query = useQuery({
    queryKey: key,
    queryFn: async (): Promise<ChatRuntime> => {
      const wire = await get<WireRuntimePublic>(`/character/runtime${demoQuery(loggedOutDemo, '?demo=logged-out')}`);
      const r = { wire, info: fromRuntimePublic(wire) };
      unreadyTries.current = r.info.ready ? 0 : unreadyTries.current + 1;
      return r;
    },
    enabled,
    // An unready kernel is reread on focus or remount: the user may have logged in elsewhere.
    staleTime: (q) => (q.state.data?.info.ready === false ? 0 : Number.POSITIVE_INFINITY),
    refetchInterval: (q) => {
      if (typeof document !== 'undefined' && document.hidden) return false;
      if (q.state.data?.info.ready !== false) return false;
      const idx = Math.max(0, unreadyTries.current - 1);
      return idx < UNREADY_BACKOFF_MS.length ? UNREADY_BACKOFF_MS[idx]! : false;
    },
  });
  /** 重新检测: the rescanning read, kept in this page's entry too. */
  const recheck = async (): Promise<ChatRuntime> => {
    unreadyTries.current = 0;
    const wire = await refreshRuntime(qc, loggedOutDemo ? 'logged-out' : null);
    const r = { wire, info: fromRuntimePublic(wire) };
    qc.setQueryData(key, r);
    return r;
  };
  return { query, recheck };
}

/** Composer inputs from the runtime: the selected kernel, and it again only when not ready. */
export function kernelState(r: ChatRuntime | undefined) {
  const info = r?.info ?? null;
  const selected = info?.runtimes.find((x) => x.id === info.selected) ?? null;
  const kernel = info && !info.ready ? selected : null;
  return { selected, kernel };
}

/** `/capabilities` share_screenshots (capabilities.py): why 附加窗口 cannot attach the window, or null when it can or nothing was read. */
export function lookOffReason(caps: { items: Record<string, { state: string; reason: string | null }> } | null): string | null {
  return caps?.items.share_screenshots?.reason === 'off' ? i18next.t('chat:load.lookOff') : null;
}

export function useLookOff(enabled: boolean) {
  return useQuery({
    queryKey: ['chat-look-off'],
    queryFn: async () => lookOffReason(await get<{ items: Record<string, { state: string; reason: string | null }> }>('/capabilities')),
    enabled,
  });
}

export interface ChatCharacter {
  id: string;
  name: string;
  /** Head art URL; absent when her package has none. */
  head?: string;
}

/** The shell's characters, one tab each; `shown` is the one the shell runs (replies by another are signed with theirs). The character page reads the same entry, so an import shows up here. */
export function useCharacters() {
  return useQuery({
    queryKey: ROSTER_KEY,
    queryFn: readRoster,
    select: (list) => ({
      list: list.map((c): ChatCharacter => ({ id: c.id, name: c.name, ...(c.head ? { head: c.head } : {}) })),
      shown: list.find((c) => c.active)?.id ?? null,
      names: Object.fromEntries(list.map((c) => [c.id, c.name])) as Record<string, string>,
    }),
  });
}

const seenKey = (id: string) => `ef.chat.seenTurns.${id}`;

/** The turn count kept for each of her topics, or null before her first visit (an older per-character number reads as null). */
function readSeen(id: string): Record<string, number> | null {
  const kept: unknown = JSON.parse(localStorage.getItem(seenKey(id)) ?? 'null');
  return kept !== null && typeof kept === 'object' ? (kept as Record<string, number>) : null;
}

const keepSeen = (id: string, seen: Record<string, number>) => localStorage.setItem(seenKey(id), JSON.stringify(seen));

/** Her turns that came since the user last left her chat, by topic: each unarchived topic's turns less the count kept for it then
 *  (a topic with none kept counts all); topics with none unread are left out. `topics` includes the archived ones; empty, her list
 *  is not loaded and nothing is kept. The counts are kept as the user leaves her (another character, another page, the window
 *  hidden); none is unread on her first visit, nor in `open` while the window shows. `id` null: no character, nothing unread. */
export function useUnread(id: string | null, topics: readonly Conversation[], open: string | null): Record<string, number> {
  const latest = useRef(topics);
  // Set after commit: leaving her keeps her counts, not the next character's.
  useEffect(() => {
    latest.current = topics;
  });
  const [visit, setVisit] = useState(0);
  // A new visit reads the kept counts again.
  const seen = useMemo(() => (id === null ? null : readSeen(id)), [id, visit]);
  const visible = document.visibilityState === 'visible';
  const openTurns = topics.find((c) => c.id === open)?.turn_count;
  useEffect(() => {
    if (id === null || open === null || openTurns === undefined || document.visibilityState !== 'visible') return;
    const kept = readSeen(id);
    if (kept?.[open] === openTurns) return;
    keepSeen(id, { ...(kept ?? Object.fromEntries(latest.current.map((c) => [c.id, c.turn_count]))), [open]: openTurns });
    setVisit((v) => v + 1);
  }, [id, open, openTurns, visit]);
  useEffect(() => {
    if (id === null) return;
    const keep = () => {
      if (latest.current.length > 0) keepSeen(id, Object.fromEntries(latest.current.map((c) => [c.id, c.turn_count])));
    };
    const shown = () => {
      if (document.visibilityState === 'hidden') keep();
      setVisit((v) => v + 1);
    };
    document.addEventListener('visibilitychange', shown);
    return () => {
      document.removeEventListener('visibilitychange', shown);
      // Hidden, the counts were kept at hide: turns since then stay unread.
      if (document.visibilityState === 'visible') keep();
    };
  }, [id]);
  if (seen === null) return {};
  return Object.fromEntries(topics.flatMap((c) => (c.archived || (visible && c.id === open) || c.turn_count <= (seen[c.id] ?? 0) ? [] : [[c.id, c.turn_count - (seen[c.id] ?? 0)]])));
}

/** `/state` character: the one on the desktop, whom agentd answers as; the avatar's pushed state keeps it current. */
export function usePresent() {
  const qc = useQueryClient();
  useEffect(
    () =>
      getBridge().avatar.onState((s) => {
        if (s.characterId == null || qc.getQueryData(['chat-present']) === s.characterId) return;
        qc.setQueryData(['chat-present'], s.characterId);
        void qc.invalidateQueries({ queryKey: ['chat-convs'] });
      }),
    [qc],
  );
  return useQuery({
    queryKey: ['chat-present'],
    queryFn: async () => (await get<{ character: string }>('/state')).character,
    staleTime: 5_000,
  });
}

/** The character whose topics hold `conv`, read from the lists of `others`; null when none does. */
export function useConvOwner(conv: string | null, others: string[], enabled: boolean) {
  return useQuery({
    queryKey: ['chat-conv-owner', conv, others],
    queryFn: async () => {
      for (const id of others) {
        const body = await get<{ conversations: WireConversation[] }>(`/conversations?character=${encodeURIComponent(id)}`);
        if (body.conversations.some((c) => c.id === conv)) return id;
      }
      return null;
    },
    enabled: enabled && conv != null && others.length > 0,
    staleTime: 5_000,
  });
}
