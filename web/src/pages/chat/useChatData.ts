import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { getBridge, type AgentdConnection } from '../../bridge';
import type { CharacterEntry } from '../../bridge/character';
import { AgentdCallError, get, seg } from '../../bridge/agentd';
import type { ConversationsResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { ROSTER_KEY, readRoster } from '../../data/roster';
import { refreshRuntime, runtimeQuery, useRuntimePublic } from '../../data/runtime';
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
  type WireInteraction,
  type WireLedgerTask,
  type WireRun,
  type WireRuntimePublic,
  type WireTaskRow,
  type WireTurn,
  type RuntimeInfo,
} from '../../domain';
import { failureText } from '../../domain/errorText';
import { kernelBreak } from '../../features/kernel';
import i18next from '../../i18n';
import { readModels } from '../settings/api';
import { providerName } from '../settings/groups/KernelSteps';

/** Demo query parameters go to the fake bridge only; agentd answers an unknown query with 400. */
export const demoQuery = (on: boolean, q: string) => (on && !window.agenticComplex ? q : '');

/** A failed read: `offline` (or an offline agentd) is a disconnect, anything else says why in words. */
function loadError(e: unknown, conn: AgentdConnection, what: string): TasksLoadError {
  const code = e instanceof AgentdCallError ? e.code : null;
  if (conn === 'offline' || code === 'offline') return new TasksLoadError('disconnected', i18next.t('chat:load.offline', { what }));
  const f = e instanceof AgentdCallError ? failureText(e) : { text: i18next.t('chat:load.noResponse'), code: null };
  return new TasksLoadError(e instanceof AgentdCallError && e.status === 404 ? 'not_found' : 'other', i18next.t('chat:load.withReason', { what, reason: f.text }), f.code);
}

interface ConvIndex {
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
      const body = await get<ConversationsResponse>(`/conversations?character=${encodeURIComponent(character ?? '')}${demoQuery(fail, '&fail=1') || demo}`).catch((e: unknown) => {
        throw loadError(e, conn, i18next.t('chat:load.conversations'));
      });
      const now = appNow();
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
  const qc = useQueryClient();
  const q = useInfiniteQuery({
    queryKey: ['chat-turns', id],
    queryFn: async ({ pageParam }) => {
      const conn = await getBridge().agentd.connection();
      return get<TurnsPage>(`/conversations/${seg(id ?? '')}/turns${pageParam != null ? `?before=${pageParam}` : ''}`).catch((e: unknown) => {
        throw loadError(e, conn, i18next.t('chat:load.turns'));
      });
    },
    initialPageParam: null as number | null,
    getNextPageParam: (last: TurnsPage) => last.before,
    enabled: id != null,
    staleTime: 5_000,
    refetchOnMount: 'always',
  });
  const { messages, turnIds } = useMemo(() => {
    const turns = [...(q.data?.pages ?? [])].reverse().flatMap((p) => p.turns);
    const messages: Message[] = turnsToMessages(turns);
    return { messages, turnIds: new Set(turns.flatMap((t) => (t.turn_id ? [t.turn_id] : []))) };
  }, [q.data]);
  // A query's own refetch reads even while disabled; with no topic there is nothing to read.
  const refetch = () => void (id != null && q.refetch());
  const newest = useRef(0);
  /** Reads the newest page again and puts its turns over the loaded ones, older pages kept; every page when they would leave a gap. */
  const refetchNewest = () => {
    if (id == null || (q.data?.pages.length ?? 0) < 2) return refetch();
    const n = ++newest.current;
    void get<TurnsPage>(`/conversations/${seg(id)}/turns`).then((fresh) => {
      // Replies can come back out of order; only the latest read may write.
      if (n !== newest.current) return;
      const old = qc.getQueryData<InfiniteData<TurnsPage, number | null>>(['chat-turns', id]);
      const head = old?.pages[0];
      const first = fresh.turns[0];
      // A read still out was started from the old pages and would write them back over this one when it lands.
      if (qc.isFetching({ queryKey: ['chat-turns', id], exact: true }) > 0) return refetch();
      if (!old || !head || !first || first.id > (head.turns.at(-1)?.id ?? Number.POSITIVE_INFINITY)) return refetch();
      if (fresh.turns.at(-1)!.id < (head.turns.at(-1)?.id ?? 0)) return;
      qc.setQueryData(['chat-turns', id], { ...old, pages: [{ turns: [...head.turns.filter((t) => t.id < first.id), ...fresh.turns], before: head.before }, ...old.pages.slice(1)] });
    }, refetch);
  };
  return { query: q, messages, turnIds, refetch, refetchNewest };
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
 * The tasks and runs are 派发任务与定时任务's: with it off only the requests are read. Nothing is read while disabled, `refetch`
 * included (a query's own refetch reads even while disabled).
 */
export function useChatTasks(conv: string | null, enabled: boolean) {
  const agent = usePlugins().personal_agent;
  const query = useQuery({
    queryKey: ['chat-tasks', conv, agent],
    queryFn: async (): Promise<ChatTasks> => {
      const conn = await getBridge().agentd.connection();
      const [tasks, interactions, runs, ledger] = await Promise.all([
        agent ? conversationTasks(conv ?? '') : [],
        get<{ requests: WireInteraction[] }>('/agent/interactions'),
        agent ? get<{ runs: WireRun[] }>('/agent/runs') : { runs: [] },
        agent ? get<{ tasks: WireLedgerTask[] }>('/tasks') : { tasks: [] },
      ]).catch((e: unknown) => {
        throw loadError(e, conn, i18next.t('chat:load.tasks'));
      });
      const now = appNow();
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
    enabled: enabled && conv != null,
    staleTime: 5_000,
    refetchOnMount: 'always',
    // A run waiting for the user moves on only through feed events (agent_run, agent_interaction), which read these again.
    refetchInterval: (query) => (document.hidden ? false
      : query.state.data?.frontRunning || Object.values(query.state.data?.base.activeRuns ?? {}).some((r) => r.state === 'running') ? 30_000 : false),
  });
  return { query, refetch: () => void (enabled && conv != null && query.refetch()) };
}

export interface ChatRuntime {
  wire: WireRuntimePublic;
  info: ReturnType<typeof fromRuntimePublic>;
}

/** Bounded backoff intervals for an unready runtime (stops after the final step until focus or manual recheck). */
const UNREADY_BACKOFF_MS = [3000, 6000, 15_000, 30_000] as const;

const chatRuntime = (wire: WireRuntimePublic): ChatRuntime => ({ wire, info: fromRuntimePublic(wire) });

/** `GET /character/runtime`, the shared entry agentd's runtime notices reread: whether the role can answer, and the kernel chain when it cannot. */
export function useRuntime(loggedOutDemo: boolean, enabled: boolean) {
  const qc = useQueryClient();
  const demo = loggedOutDemo ? 'logged-out' : null;
  const unreadyTries = useRef(0);
  const counted = useRef(0);
  useRuntimePublic({ demo, enabled });
  const query = useQuery({
    ...runtimeQuery(demo),
    select: chatRuntime,
    enabled,
    // An unready kernel is reread on focus or remount: the user may have logged in elsewhere.
    staleTime: (q) => (q.state.data?.ready === false ? 0 : Number.POSITIVE_INFINITY),
    refetchInterval: (q) => {
      if (document.hidden || !q.state.data) return false;
      // Each read counts once, whichever reader made it.
      if (q.state.dataUpdatedAt !== counted.current) {
        counted.current = q.state.dataUpdatedAt;
        unreadyTries.current = q.state.data.ready ? 0 : unreadyTries.current + 1;
      }
      if (q.state.data.ready) return false;
      const idx = Math.max(0, unreadyTries.current - 1);
      return idx < UNREADY_BACKOFF_MS.length ? UNREADY_BACKOFF_MS[idx]! : false;
    },
  });
  /** 重新检测: the rescanning read, which replaces the shared entry. */
  const recheck = async (): Promise<ChatRuntime> => {
    unreadyTries.current = 0;
    return chatRuntime(await refreshRuntime(qc, demo));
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

/** For Pi without a connection (`on`): its saved provider when that provider's key is what is missing (`/model/settings`),
 *  and a signed-in engine it could go back to; null otherwise. */
export function usePiKeyMissing(on: boolean, runtimes: readonly RuntimeInfo[] | undefined): { provider: string; other: string | null } | null {
  const models = useQuery({ queryKey: ['settings', 'models'], queryFn: readModels, enabled: on });
  const m = on ? models.data : undefined;
  const cfg = m?.backends[m.provider];
  if (!m || m.provider === 'chatgpt' || (m.provider === 'pi_catalog' && !cfg?.pi_provider) || cfg?.has_key) return null;
  const other = runtimes?.find((r) => r.id !== 'pi' && r.authenticated === true && kernelBreak(r) < 0);
  return { provider: providerName(m), other: other?.name ?? null };
}

export interface ChatCharacter {
  id: string;
  name: string;
  /** Head art URL; absent when her package has none. */
  head?: string;
  gender?: CharacterEntry['gender'];
}

/** The shell's characters, one tab each; `shown` is the one the shell runs (replies by another are signed with theirs). The character page reads the same entry, so an import shows up here. */
export function useCharacters() {
  return useQuery({
    queryKey: ROSTER_KEY,
    queryFn: readRoster,
    select: (list) => ({
      list: list.map((c): ChatCharacter => ({ id: c.id, name: c.name, ...(c.head ? { head: c.head } : {}), ...(c.gender ? { gender: c.gender } : {}) })),
      shown: list.find((c) => c.active)?.id ?? null,
      names: Object.fromEntries(list.map((c) => [c.id, c.name])) as Record<string, string>,
    }),
  });
}

const seenKey = (id: string) => `ef.chat.seenTurns.${id}`;

/** The turn count kept for each of her topics, or null before her first visit. */
const readSeen = (id: string) => JSON.parse(localStorage.getItem(seenKey(id)) ?? 'null') as Record<string, number> | null;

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
        const body = await get<ConversationsResponse>(`/conversations?character=${encodeURIComponent(id)}`);
        if (body.conversations.some((c) => c.id === conv)) return id;
      }
      return null;
    },
    enabled: enabled && conv != null && others.length > 0,
    staleTime: 5_000,
  });
}
