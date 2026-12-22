// Tasks data, local overrides and actions behind the task page's 进行中 and 已完成.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { appNow } from '../../bridge/clock';
import type { Delivery } from '../../domain';
import type { DecideFailCode } from '../../features/task';
import type { DemoState } from '../../shell/demo';
import { useToast } from '../../shell/toast';
import { joinTasks, PENDING_KEY, usePending, type PendingBase, type TasksList, type TasksListPage } from '../../data/tasksBase';
import { createTasksActions, NATIVE_OFF, type NativeOff } from './actions';
import { buildCards, sortCards } from './board';
import { useClock, useReceipts } from './live';
import { deriveView, emptyLocal, withPlans, type TasksLocal } from './model';
import { runGroups } from './rows';
import { useKernelName, useTasksFeed, useTasksList, type TaskExtras } from './useTasksData';

const EMPTY_LIST: TasksList = { tasks: [], deliveries: [], sessions: [], goals: [], activeRuns: {}, roleMissing: false };
const NO_PENDING: PendingBase = { approvals: [], questions: [] };
export const REST_GAP_MS = 30_000;

/** `selected` reads the task the page shows; its run's live events refresh its steps. `select` moves the page's selection. */
export function useTaskDesk(state: DemoState | null, demo: string | null, selected: () => string | null, select: (id: string | null) => void) {
  const loading = state === 'loading';
  const roleFail = state === 'error';
  const live = !loading && state !== 'empty';
  const list = useTasksList(roleFail, live, demo);
  const pend = usePending(live);
  const queryClient = useQueryClient();
  const now = useClock();
  const kernel = useKernelName();
  // The rest of the pages are read after the first, from the first's cursors.
  const { key } = list;
  const restTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(restTimer.current), []);
  const readRest = useCallback(() => queryClient.refetchQueries({ queryKey: [...key, 'rest'], exact: true }), [queryClient, key]);
  // A feed event reads every page past the first at most once per REST_GAP_MS; the wait's end reads the changes it held back.
  // A first page with other cursors ends where the held pages do not begin: a row it pushed down is in neither, so they are read at once.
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
  const read = useCallback((later: (moved: boolean) => unknown) => {
    const from = queryClient.getQueryData<TasksListPage>(key)?.next;
    return Promise.all([
      queryClient.refetchQueries({ queryKey: key, exact: true }).then(() => {
        const to = queryClient.getQueryData<TasksListPage>(key)?.next;
        return later(from?.tasks !== to?.tasks || from?.deliveries !== to?.deliveries);
      }),
      queryClient.refetchQueries({ queryKey: PENDING_KEY }),
      queryClient.invalidateQueries({ queryKey: ['task-extras'] }),
      queryClient.invalidateQueries({ queryKey: ['session-lines'] }),
      // A schedule's occurrences start and settle as jobs; their feed events land here.
      queryClient.invalidateQueries({ queryKey: ['schedules'] }),
      queryClient.invalidateQueries({ queryKey: ['reminders'] }),
    ]);
  }, [queryClient, key]);
  const reload = useCallback(() => read(readRest), [read, readRest]);
  const selectedRun = useRef<(runId: string) => boolean>(() => false);
  const { plans, tools } = useTasksFeed(
    (what) => (what === 'base' ? read(feedRest) : queryClient.invalidateQueries({ queryKey: what === 'reminders' ? ['reminders'] : ['task-extras'] })),
    (runId) => selectedRun.current(runId),
  );
  useEffect(() => {
    // Task events can arrive while another page owns the window. Read again after reconnecting the feed.
    if (live && queryClient.getQueryData(key)) void reload();
  }, [key, live, queryClient, reload]);
  const listData = loading ? undefined : state === 'empty' ? EMPTY_LIST : list.data;
  const pendData = loading ? undefined : state === 'empty' ? NO_PENDING : pend.data;
  const data = useMemo(() => (listData || pendData ? withPlans(joinTasks(listData ?? EMPTY_LIST, pendData ?? NO_PENDING), plans, tools) : null), [listData, pendData, plans, tools]);
  // A receipt's reply carries the delivery's next revision; put it where the next decision reads it, unless a newer or redacted copy is there.
  const patchDelivery = useCallback(
    (d: Delivery) => {
      const older = (x: Delivery) => x.id === d.id && d.revision > x.revision && !x.redacted;
      queryClient.setQueriesData<TasksListPage>({ queryKey: ['tasks-page', roleFail, demo] }, (b) =>
        b ? { ...b, deliveries: b.deliveries.map((x) => (older(x) ? d : x)), tasks: b.tasks.map((t) => (t.delivery && older(t.delivery) ? { ...t, delivery: d } : t)) } : b,
      );
    },
    [queryClient, roleFail, demo],
  );
  const receipt = useReceipts(data?.deliveries ?? [], patchDelivery, reload);
  const [local, setLocal] = useState<TasksLocal>(emptyLocal);
  const [stopIds, setStopIds] = useState<string[] | null>(null);
  // A failed decision belongs to the task it was sent for; another task's detail does not show it.
  const [decided, setDecided] = useState<{ sel: string | null; code: DecideFailCode } | null>(null);
  const decideFailFor = (id: string) => (decided?.sel === id ? decided.code : null);
  const setDecideFail = (code: DecideFailCode | null, taskId: string | null = null) => setDecided(code ? { sel: taskId, code } : null);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const [nativeOff, setNativeOff] = useState<NativeOff>({});
  const push = useToast();

  const view = useMemo(() => (data ? deriveView(data, local) : null), [data, local]);
  const cards = useMemo(() => (view ? sortCards(buildCards(view, now)) : []), [view, now]);
  const runs = useMemo(() => (view ? runGroups(view, cards, now) : []), [view, cards, now]);
  // Items are decided on 进行中, so the selection moves along its rows.
  const order = useMemo(() => runs.flatMap((g) => g.rows.map((r) => r.id)), [runs]);

  const actions = view
    ? createTasksActions({
        view,
        setLocal,
        push,
        order,
        select: (id) => {
          setDecideFail(null);
          select(id);
        },
        setDecideFail,
        setBusy,
        askStop: setStopIds,
        retrySteps: () => setRetry((r) => r + 1),
        reload,
        now: appNow,
        nativeOff: (entry) => setNativeOff((o) => ({ ...o, [entry]: NATIVE_OFF[entry] })),
      })
    : null;

  selectedRun.current = (runId) => {
    const id = selected();
    return (
      id != null &&
      (view?.activeRuns[id]?.run_id === runId ||
        queryClient.getQueriesData<TaskExtras>({ queryKey: ['task-extras', id] }).some(([, x]) => !!x && (x.steps.some((s) => s.run_id === runId) || x.runs.some((r) => r.run_id === runId))))
    );
  };

  return {
    now,
    list,
    pend,
    kernel,
    view,
    listReady: listData != null,
    reload,
    receipt,
    push,
    cards,
    /** 进行中's groups. */
    runs,
    actions,
    stopIds,
    setStopIds,
    decideFailFor,
    busy,
    retry,
    nativeOff,
  };
}

export type TaskDesk = ReturnType<typeof useTaskDesk>;
