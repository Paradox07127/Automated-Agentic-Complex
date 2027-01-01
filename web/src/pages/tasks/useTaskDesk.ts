// Tasks data, local overrides and actions behind the task page's 进行中 and 已完成.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { reread } from '../../data/queryClient';
import { PENDING_KEY, usePending, type PendingBase, type TasksList } from '../../data/tasksBase';
import { createTasksActions } from './actions';
import { CODING_KEY, CODING_LIST_KEY } from './codingSessions';
import { useNow } from '../../shell/clock';
import { deriveView, emptyLocal, withFeed, type TasksLocal } from './model';
import { runGroups } from './rows';
import { useTasksFeed, useTasksList, type TaskExtras } from './useTasksData';

const EMPTY_LIST: Pick<TasksList, 'tasks' | 'sessions'> = { tasks: [], sessions: [] };
const NO_PENDING: PendingBase = { approvals: [], questions: [] };
const REST_GAP_MS = 30_000;

/** `selected` reads the task the page shows; its run's live events refresh its steps. `select` moves the page's selection. */
export function useTaskDesk(selected: () => string | null, tab: () => string, select: (id: string | null, keepNote?: boolean) => void) {
  const list = useTasksList();
  const pend = usePending();
  const queryClient = useQueryClient();
  const now = useNow(30_000);
  // The rest of the pages are read after the first, from the first's cursor.
  const { key } = list;
  const restTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => {
    clearTimeout(restTimer.current);
    restTimer.current = undefined;
  }, [key]);
  const readRest = useCallback(() => queryClient.refetchQueries({ type: 'active', queryKey: [...key, 'rest'], exact: true }), [queryClient, key]);
  // A feed event reads every page past the first at most once per REST_GAP_MS; the wait's end reads the changes it held back.
  // A first page with another cursor ends where the held pages do not begin: a row it pushed down is in neither, so they are read at once.
  const feedRest = useCallback((moved: boolean) => {
    if (moved) {
      clearTimeout(restTimer.current);
      restTimer.current = undefined;
      return readRest();
    }
    if (restTimer.current !== undefined) return;
    const wait = (queryClient.getQueryState([...key, 'rest'])?.dataUpdatedAt ?? 0) + REST_GAP_MS - Date.now();
    if (wait <= 0) return readRest();
    restTimer.current = setTimeout(() => {
      restTimer.current = undefined;
      void readRest();
    }, wait);
  }, [queryClient, key, readRest]);
  const read = useCallback((later: (moved: boolean) => unknown, runs: boolean) => {
    const from = queryClient.getQueryData<TasksList>(key)?.next;
    return Promise.all([
      queryClient.refetchQueries({ type: 'active', queryKey: key, exact: true }).then(() => later(from !== queryClient.getQueryData<TasksList>(key)?.next)),
      queryClient.refetchQueries({ type: 'active', queryKey: PENDING_KEY }),
      // The open session after the list: one that left it is read no more.
      reread(queryClient, { queryKey: CODING_LIST_KEY }).then(() => queryClient.invalidateQueries({ queryKey: CODING_KEY })),
      runs && queryClient.invalidateQueries({ queryKey: ['task-extras'] }),
    ]);
  }, [queryClient, key]);
  const reload = useCallback(() => Promise.all([read(readRest, true), queryClient.invalidateQueries({ queryKey: ['session-lines'] })]), [read, readRest, queryClient]);
  const selectedRun = useRef<(runId: string) => boolean>(() => false);
  const { plans, tools } = useTasksFeed(
    (what, runs) => (what === 'base' ? read(feedRest, runs) : what === 'all' ? reload() : queryClient.invalidateQueries({ queryKey: [what === 'timed' ? what : 'task-extras'] })),
    (runId) => selectedRun.current(runId),
  );
  useEffect(() => {
    // Task events can arrive while another page owns the window. Read again after reconnecting the feed.
    if (queryClient.getQueryData(key)) void reload();
  }, [key, queryClient, reload]);
  const listData = list.data;
  const pendData = pend.data;
  const data = useMemo(() => (listData || pendData ? withFeed({ ...(listData ?? EMPTY_LIST), ...(pendData ?? NO_PENDING) }, plans, tools) : null), [listData, pendData, plans, tools]);
  const [local, setLocal] = useState<TasksLocal>(emptyLocal);

  const view = useMemo(() => (data ? deriveView(data, local) : null), [data, local]);
  const runs = useMemo(() => (view ? runGroups(view, now) : []), [view, now]);
  // Items are decided on 进行中, so the selection moves along its rows.
  const order = useMemo(() => runs.flatMap((g) => g.rows.map((r) => r.id)), [runs]);

  const actions = view
    ? createTasksActions({
        view,
        setLocal,
        order,
        selected,
        tab,
        select,
        reload,
      })
    : null;

  selectedRun.current = (runId) => {
    const id = selected();
    return id != null && (view?.tasks.find((t) => t.id === id)?.run_id === runId || !!queryClient.getQueryData<TaskExtras>(['task-extras', id])?.runIds.includes(runId));
  };

  return {
    now,
    list,
    pend,
    view,
    listReady: listData != null,
    reload,
    /** 进行中's groups. */
    runs,
    actions,
  };
}

export type TaskDesk = ReturnType<typeof useTaskDesk>;
