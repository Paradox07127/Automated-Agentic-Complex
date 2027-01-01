import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import type { CharacterEntry } from '../../bridge/character';
import { get, seg } from '../../bridge/agentd';
import type { ConversationsResponse, ConversationsTurnsResponse, WorkResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { CONVERSATIONS_KEY, seenKey } from '../../data/conversations';
import { reread } from '../../data/queryClient';
import { ROSTER_KEY, readRoster } from '../../data/roster';
import { useSavedSettings } from '../../data/settings';
import { refreshRuntime, RUNTIME_QUERY, useRuntimePublic } from '../../data/runtime';
import { usePlugins } from '../../shell/plugins';
import {
  fromApproval,
  fromConversation,
  fromInteraction,
  fromRuntimePublic,
  fromWork,
  turnsToMessages,
  type Approval,
  type Conversation,
  type Question,
  type Task,
  type WireApproval,
  type WireInteraction,
  type WireRun,
  type WireRuntimePublic,
  type RuntimeInfo,
} from '../../domain';
import { kernelBreak } from '../../features/kernel';
import { MODELS_QUERY } from '../settings/api';
import { providerName } from '../settings/groups/EngineState';

interface ConvIndex {
  /** Not archived, pinned first then newest. */
  conversations: Conversation[];
  archived: Conversation[];
  /** agentd is running a turn or a line somewhere (control_panel `_busy`). */
  busy: boolean;
}

/** Her conversations. */
export function useConversations(character: string | null) {
  return useQuery({
    queryKey: [...CONVERSATIONS_KEY, character],
    queryFn: async (): Promise<ConvIndex> => {
      const body = await get<ConversationsResponse>(`/conversations?character=${encodeURIComponent(character ?? '')}`);
      const rows = body.conversations.map(fromConversation);
      return {
        conversations: rows.filter((c) => !c.archived),
        archived: rows.filter((c) => c.archived),
        busy: body.busy,
      };
    },
    enabled: character != null,
    staleTime: 5_000,
    refetchOnMount: 'always',
  });
}

/** `at`: when it was read (performance.now). */
type TurnsPage = ConversationsTurnsResponse & { at: number };
const readPage = async (id: string, before: number | null = null): Promise<TurnsPage> => ({
  ...(await get<ConversationsTurnsResponse>(`/conversations/${seg(id)}/turns${before != null ? `?before=${before}` : ''}`)), at: performance.now(),
});
/** A line of the user's that agentd is answering, with the reply up to feed number `seq`. */
export type RunningTurn = TurnsPage['running'][number];

/** `GET /conversations/{id}/turns`, newest page first; `fetchNextPage` reads the page before the oldest one. */
export function useTurns(id: string | null) {
  const qc = useQueryClient();
  const opened = useMemo(() => performance.now(), [id]);
  const q = useInfiniteQuery({
    queryKey: ['chat-turns', id],
    queryFn: ({ pageParam }) => readPage(id ?? '', pageParam),
    initialPageParam: null as number | null,
    getNextPageParam: (last: TurnsPage) => last.before,
    enabled: id != null,
    refetchOnMount: 'always',
  });
  const read = useMemo(() => {
    const wire = [...(q.data?.pages ?? [])].reverse().flatMap((p) => p.turns);
    const turnIds = new Set(wire.map((t) => t.turn_id));
    const newest = q.data?.pages[0];
    // A page kept from an earlier visit names lines that may have ended since.
    const running = (newest && newest.at >= opened && newest.running || []).filter((r) => !turnIds.has(r.turn_id));
    return { wire, messages: turnsToMessages(wire), turnIds, running };
  }, [q.data, opened]);
  const newestAt = q.data?.pages[0]?.at ?? opened;
  // A read begun on an earlier visit can bring a newest page from before this one.
  useEffect(() => {
    if (q.status === 'success' && !q.isFetching && newestAt < opened) void q.refetch();
  }, [q.status, q.isFetching, newestAt, opened]);
  // A query's own refetch reads even while disabled; with no topic there is nothing to read.
  const refetch = () => void (id != null && reread(qc, { queryKey: ['chat-turns', id], exact: true }));
  const newest = useRef(0);
  /** Reads the newest page again and puts its turns over the loaded ones, older pages kept; every page when they would leave a gap. */
  const refetchNewest = () => {
    if (id == null || (q.data?.pages.length ?? 0) < 2) return refetch();
    const n = ++newest.current;
    void readPage(id).then((fresh) => {
      // Replies can come back out of order; only the latest read may write.
      if (n !== newest.current) return;
      const old = qc.getQueryData<InfiniteData<TurnsPage, number | null>>(['chat-turns', id]);
      const head = old?.pages[0];
      const first = fresh.turns[0];
      // A read still out was started from the old pages and would write them back over this one when it lands.
      if (qc.isFetching({ queryKey: ['chat-turns', id], exact: true }) > 0) return refetch();
      if (!old || !head || !first || first.id > (head.turns.at(-1)?.id ?? Number.POSITIVE_INFINITY)) return refetch();
      if (fresh.turns.at(-1)!.id < (head.turns.at(-1)?.id ?? 0)) return;
      qc.setQueryData(['chat-turns', id], { ...old, pages: [{ turns: [...head.turns.filter((t) => t.id < first.id), ...fresh.turns], before: head.before, running: fresh.running, at: fresh.at }, ...old.pages.slice(1)] });
    }, refetch);
  };
  const gone = useRef(new Set<string>());
  // The turns on screen stay until the page leaves their topic: taken out before, they would be read again.
  useEffect(() => () => {
    if (id != null && gone.current.has(id)) qc.removeQueries({ queryKey: ['chat-turns', id], exact: true });
  }, [id]);
  /** Keeps nothing of `conv`, which was deleted. */
  const forget = (conv: string) => {
    gone.current.add(conv);
    qc.removeQueries({ queryKey: ['chat-turns', conv], exact: true, type: 'inactive' });
  };
  return { query: q, ...read, refetch, refetchNewest, forget };
}

export interface ChatTasks {
  approvals: Approval[];
  questions: Question[];
  /** The topic's role task whose run goes now, a foreground one first, and that run: 停止 asks before it stops that run, and a side reply names it. */
  task: Task | null;
  run: WireRun | null;
  /** A foreground run (not `bg-`) is running anywhere: agentd answers a new line in a side session. */
  frontRunning: boolean;
  /** The selected conversation's current model run, even when it has no task card. */
  activeTurn?: Pick<WireRun, 'run_id' | 'generation'>;
}

/** A foreground run is going; `bg-` jobs and the observation `semantic-` runs (services/semantic.py) have their own sessions. */
const inFront = (r: WireRun) => r.state === 'running' && !r.run_id.startsWith('bg-') && !r.run_id.startsWith('semantic-');

/** The work of topic `conv` that one of `runs`, its live runs, is at. */
async function taskOf(conv: string, runs: readonly WireRun[]): Promise<Pick<ChatTasks, 'task' | 'run'>> {
  if (!runs.some((r) => r.task_id != null || r.run_id.startsWith('bg-'))) return { task: null, run: null };
  const { work } = await get<WorkResponse>(`/work?conversation_id=${encodeURIComponent(conv)}`);
  const live = work.flatMap((w) => runs.filter((r) => r.run_id === w.run_id).map((run) => ({ task: fromWork(w), run })));
  return live.find(({ run }) => !run.run_id.startsWith('bg-')) ?? live[0] ?? { task: null, run: null };
}

/**
 * The conversation's requests, and the task it runs now (`/agent/runs` gives the live run). The runs and the task are
 * 派发任务与定时任务's: with it off only the approvals and questions are read. Nothing is read while disabled, `refetch` included
 * (a query's own refetch reads even while disabled).
 */
export function useChatTasks(conv: string | null) {
  const qc = useQueryClient();
  const agent = usePlugins().personal_agent;
  const queryKey = ['chat-tasks', conv, agent];
  const query = useQuery({
    queryKey,
    queryFn: async (): Promise<ChatTasks> => {
      const [{ approvals }, interactions, { runs }] = await Promise.all([
        get<{ approvals: WireApproval[] }>('/approvals'),
        get<{ requests: WireInteraction[] }>('/agent/interactions'),
        agent ? get<{ runs: WireRun[] }>('/agent/runs') : { runs: [] },
      ]);
      const now = appNow();
      const here = runs.filter((r) => r.conversation_id === conv && (r.state === 'running' || r.state === 'waiting_user'));
      return {
        ...(await taskOf(conv!, here)),
        approvals: approvals.map((w) => fromApproval(w, now)),
        questions: interactions.requests.map(fromInteraction),
        frontRunning: runs.some(inFront),
        activeTurn: here.find(inFront),
      };
    },
    enabled: conv != null,
    staleTime: 5_000,
    refetchOnMount: 'always',
  });
  const waiting = useRef<string | null>(null);
  /** Events that come while a read is out share one read after it. */
  const refetch = () => {
    if (conv == null || waiting.current === conv) return;
    if (qc.isFetching({ queryKey, exact: true }) === 0) return void query.refetch();
    waiting.current = conv;
    void query.refetch({ cancelRefetch: false }).then(() => {
      if (waiting.current !== conv) return;
      waiting.current = null;
      void qc.refetchQueries({ queryKey, exact: true, type: 'active' });
    });
  };
  return { query, refetch };
}

export interface ChatRuntime {
  wire: WireRuntimePublic;
  info: ReturnType<typeof fromRuntimePublic>;
}

/** Rereads of an unready runtime, in ms; after the last none until focus or 重新检测. */
const UNREADY_BACKOFF_MS = [3000, 6000, 15_000, 30_000] as const;

const chatRuntime = (wire: WireRuntimePublic): ChatRuntime => ({ wire, info: fromRuntimePublic(wire) });

/** `GET /character/runtime`, the shared entry agentd's runtime notices reread: whether the role can answer, and the kernel chain when it cannot. */
export function useRuntime() {
  const qc = useQueryClient();
  const unreadyTries = useRef(0);
  const counted = useRef(0);
  useRuntimePublic();
  const query = useQuery({
    ...RUNTIME_QUERY,
    select: chatRuntime,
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
      return UNREADY_BACKOFF_MS[Math.max(0, unreadyTries.current - 1)] ?? false;
    },
  });
  /** 重新检测: the rescanning read, which replaces the shared entry. */
  const recheck = async (): Promise<ChatRuntime> => {
    unreadyTries.current = 0;
    return chatRuntime(await refreshRuntime(qc));
  };
  return { query, recheck };
}

/** Composer inputs from the runtime: the selected kernel, and it again only when not ready. */
export function kernelState(r: ChatRuntime | undefined) {
  const selected = r?.info.runtimes.find((x) => x.id === r.info.selected) ?? null;
  return { selected, kernel: r?.info.ready ? null : selected };
}

/** For Pi without a connection (`on`): its saved provider when that provider's key is what is missing (`/model/settings`),
 *  and a signed-in engine it could go back to; null otherwise. */
export function usePiKeyMissing(on: boolean, runtimes: readonly RuntimeInfo[] | undefined): { provider: string; other: string | null } | null {
  const models = useQuery({ ...MODELS_QUERY, enabled: on });
  const m = on ? models.data : undefined;
  const cfg = m?.backends[m.provider];
  if (!m || m.provider === 'chatgpt' || (m.provider === 'pi_catalog' && !cfg?.pi_provider) || cfg?.has_key) return null;
  const other = runtimes?.find((r) => r.id !== 'pi' && r.authenticated === true && kernelBreak(r) < 0);
  return { provider: providerName(m), other: other?.name ?? null };
}

/** `head`: her head art's URL; absent when her package has none. */
export type ChatCharacter = Pick<CharacterEntry, 'id' | 'name' | 'head' | 'gender'>;

export type Stickers = NonNullable<CharacterEntry['stickers']>;

const chatRoster = (list: CharacterEntry[]) => ({
  list: list as ChatCharacter[],
  shown: list.find((c) => c.active)?.id ?? null,
  names: Object.fromEntries(list.map((c) => [c.id, c.name])),
  stickers: Object.fromEntries(list.map((c) => [c.id, c.stickers ?? {}])),
});

/** The shell's characters, one tab each; `shown` is the one the shell runs (replies by another are signed with theirs). The character page reads the same entry, so an import shows up here. */
export function useCharacters() {
  return useQuery({
    queryKey: ROSTER_KEY,
    queryFn: readRoster,
    select: chatRoster,
  });
}

/** The stickers to show, by character id and name: the fan-made ones only while 「同人表情」 is on. */
export function useStickers(): Record<string, Stickers> {
  const all = useCharacters().data?.stickers;
  const saved = useSavedSettings().data;
  const fan = saved !== undefined && saved['beh.fanStickers'] !== false;
  return useMemo(() => Object.fromEntries(Object.entries(all ?? {}).map(([id, own]) => [id, Object.fromEntries(Object.entries(own).filter(([, one]) => fan || !one.fan))])), [all, fan]);
}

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

/** Who answers messages, even when hidden or without a desktop model. */
export function usePresent() {
  const qc = useQueryClient();
  useEffect(
    () =>
      getBridge().app.onRuntime((s) => {
        const id = s.character.current ?? s.avatar.character;
        if (id === null || qc.getQueryData(['chat-present']) === id) return;
        qc.setQueryData(['chat-present'], id);
        void qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      }),
    [qc],
  );
  return useQuery({
    queryKey: ['chat-present'],
    queryFn: async () => (await get<{ character: string | null }>('/state')).character,
    refetchOnMount: 'always',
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
