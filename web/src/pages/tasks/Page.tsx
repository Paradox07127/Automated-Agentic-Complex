// 任务页（游戏任务面板）：页签 进行中 / 定时 / 已完成，左列表右详情，底栏放对选中项的操作；地址里是 tab=、sel=、create=。
// 新任务在对话里交代；派发任务与定时任务开着时，底栏的新建、⌘N、create= 也打开新建任务和定时任务的编辑器。只开智能体会话时没有定时和新建。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker, useNavigate, useRouterState } from '@tanstack/react-router';
import { getBridge } from '../../bridge';
import { appNow } from '../../bridge/clock';
import { resumeOf, StopConfirm } from '../../features/task';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { useGo } from '../../shell/nav';
import { isPluginOff, usePlugins } from '../../shell/plugins';
import { routeOff, switchRoute } from '../../shell/switches';
import { useToast } from '../../shell/toast';
import { Btn, Dialog, Empty, isTyping, overlayOpen, SearchField, Skel, Tabs } from '../../ui';
import { Ground, PowerState } from '../../ui/game';
import { TasksLoadError } from '../../data/tasksBase';
import type { Approval, Question, Task } from '../../domain';
import { route as chatRoute } from '../chat/route';
import { useCharacters } from '../chat/useChatData';
import { failMessage } from './actions';
import { BottomBar, canNote, NewButton } from './Bottom';
import { dispatchFailText, pickFolder, submitDraft } from './create';
import { draftFromSchedule, newDraft, problemOf, schedulePayload, type EditDraft } from './draft';
import { Editor } from './Editor';
import { TypeIcon, Warn } from './Glyphs';
import { ItemDetail } from './ItemDetail';
import { Group, ListHead, ReminderGroup } from './List';
import { parseTasksParams, type CreateKind, type TasksTab } from './params';
import { pendingReminders, useReminderCancel, useReminders } from './reminders';
import { doneGroups, endedTasks, matches, schedGroups, type RowGroup } from './rows';
import { ScheduleDetail } from './ScheduleDetail';
import { useContextOptions, useSchedules, useScheduleWrites } from './schedules';
import { TaskDetail } from './TaskDetail';
import { useInfoIn, useListIn } from './motion';
import { useTaskDesk } from './useTaskDesk';
import blank from './Empty.module.css';
import styles from './Page.module.css';

/** 已完成 shows this many more per 再往前. */
const PAGE = 20;

function ListCol({ label, children }: { label: string; children: ReactNode }) {
  const ref = useListIn<HTMLElement>();
  return (
    <section ref={ref} className={styles.list} data-g="list" aria-label={label}>
      {children}
    </section>
  );
}

function DetailCol({ label, children }: { label: string; children: ReactNode }) {
  const ref = useInfoIn<HTMLElement>();
  return (
    <section ref={ref} className={styles.detail} data-g="body" aria-label={label}>
      {children}
    </section>
  );
}

export function TasksPage() {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell', 'overview']);
  const plugins = usePlugins();
  // The route also opens for 智能体会话 alone: then no schedules, no editor and no 定时 tab.
  const agentOn = plugins.personal_agent;
  const tabList = [
    { id: 'run', label: t('common:status.inProgress'), icon: 'mission' as const },
    ...(agentOn ? [{ id: 'sched', label: t('page.tabs.sched'), icon: 'ui_main_menu_date_btn' as const }] : []),
    { id: 'done', label: t('common:nav.history'), icon: 'narrate' as const },
  ];
  const { state, demo } = useDemo();
  const go = useGo();
  const push = useToast();
  const dev = useDevMode();
  const navigate = useNavigate();
  // A jump elsewhere keeps this page on screen under the new URL until the next page loads; only its own path's query counts.
  const [path] = useState(useRouterState({ select: (s) => s.location.pathname }));
  const search = useRouterState({ select: (s) => (s.location.pathname === path ? s.location.searchStr : '') });
  const params = useMemo(() => parseTasksParams(search), [search]);
  const put = (next: { tab?: TasksTab | undefined; sel?: string | undefined; create?: undefined }) =>
    void navigate({ to: path, search: (prev: Record<string, unknown>) => ({ ...prev, ...next }), replace: true });

  const [draft, setDraft] = useState<EditDraft | null>(null);
  const [base, setBase] = useState<string>('');
  const [leave, setLeave] = useState<(() => void) | null>(null);
  const [note, setNote] = useState(false);
  const [reject, setReject] = useState(false);
  const [q, setQ] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const [del, setDel] = useState<string | null>(null);
  const [stopping, setStopping] = useState<readonly Task['id'][]>([]);

  const chars = useCharacters();
  const who = (chars.data?.shown && chars.data.names[chars.data.shown]) || t('common:nav.operator');
  // The task in the detail, known only after the desk's rows are read; the feed asks for it per event.
  const shown = useRef<string | null>(null);
  const desk = useTaskDesk(state, demo, () => shown.current, (id) => {
    setNote(false);
    setReject(false);
    put({ sel: id ?? undefined });
  });
  const sched = useSchedules(state, agentOn);
  const writes = useScheduleWrites(push);
  const rem = useReminders(state, agentOn);
  const remCancel = useReminderCancel(state, push);
  const opts = useContextOptions(state !== 'loading' && agentOn, desk.now);
  const convTitle = (id: string) => opts.data?.conversations?.find((c) => c.id === id)?.label ?? null;
  const view = desk.view;
  const now = desk.now;

  const ended = useMemo(() => (view ? endedTasks(view) : []), [view]);
  const hits = useMemo(() => ended.filter((t) => matches(t, q.trim())), [ended, q]);
  const scheds = agentOn ? (sched.data ?? []) : [];
  const runList = desk.runs;
  // A task picked in 进行中 that has ended since (stopped, done, failed) goes on in 已完成.
  const endedSel = params.tab === 'run' && !!params.sel && ended.some((t) => t.id === params.sel) && !runList.some((g) => g.rows.some((r) => r.id === params.sel || r.keys?.includes(params.sel!)));
  // A bare `sel` picks the tab it belongs to.
  const tab: TasksTab = (params.tab === 'sched' && !agentOn ? undefined : endedSel ? 'done' : params.tab) ?? (params.sel && scheds.some((s) => s.schedule_id === params.sel) ? 'sched' : params.sel && ended.some((t) => t.id === params.sel) ? 'done' : 'run');
  const groups: RowGroup[] = useMemo(() => {
    if (tab === 'sched') return schedGroups(scheds, now);
    if (!view) return [];
    if (tab === 'run') return runList;
    return doneGroups(hits.slice(0, limit), view, now);
  }, [tab, scheds, view, runList, hits, limit, now]);
  const ids = groups.flatMap((g) => g.rows.map((r) => r.id));
  const reminders = tab === 'sched' ? pendingReminders(rem.data ?? [], now) : [];
  // A `sel` naming an open item or an external session picks the row that holds it.
  const keyed = params.sel && !ids.includes(params.sel) ? groups.flatMap((g) => g.rows).find((r) => r.keys?.includes(params.sel!))?.id : undefined;
  // An explicit `sel` that is not in the tab selects nothing; the detail says so. 已完成 knows it past the search and the page shown.
  const sel = params.sel ? (keyed ?? (ids.includes(params.sel) || (tab === 'done' && ended.some((t) => t.id === params.sel)) ? params.sel : null)) : (ids[0] ?? null);
  const task = tab !== 'sched' && sel ? (view?.tasks.find((t) => t.id === sel) ?? null) : null;
  shown.current = task?.id ?? null;
  const item = tab === 'run' && sel && !task ? (view?.pending.find((p): p is Approval | Question => p.id === sel && p.kind !== 'review') ?? null) : null;
  const openTurn = dev ? (turn: string) => go({ page: 'diag', tab: 'turns', turn }) : undefined;
  const schedule = tab === 'sched' && sel ? (scheds.find((s) => s.schedule_id === sel) ?? null) : null;
  const waiting = runList.some((g) => g.key === 'wait');
  // 立即运行 waits only on what blocks it now: a scope no longer in force or not read, not the last run's error.
  const scopeGone = !!schedule?.scope_id && !!opts.data?.scopes && !opts.data.scopes.some((x) => x.id === schedule.scope_id);
  const scopeUnread = !!schedule?.scope_id && opts.data?.scopes === null;
  const retryOpts = () => void opts.refetch();

  // A row that leaves 进行中 failed says so once, unless `sel` names it: only then does the detail follow it to 已完成.
  // So does a task created since the page opened that is failed when first read; older ones a later page brings in do not.
  const running = useRef<ReadonlySet<string> | null>(null);
  const known = useRef<ReadonlySet<string>>(new Set());
  const [opened] = useState(appNow);
  useEffect(() => {
    if (!view) return;
    const was = running.current;
    const ids = new Set(runList.flatMap((g) => g.rows.map((r) => r.id)));
    running.current = ids;
    const seen = known.current;
    known.current = new Set(view.tasks.map((x) => x.id));
    const fresh = was ? view.tasks.flatMap((x) => (!seen.has(x.id) && x.created_at >= opened ? [x.id] : [])) : [];
    for (const id of [...(was ?? []), ...fresh]) {
      if (ids.has(id) || view.effective[id] !== 'failed' || id === params.sel) continue;
      const title = view.tasks.find((x) => x.id === id)?.title || t('overview:events.untitled');
      push(t('page.failedNotice', { title }), { severity: 'danger', action: { label: t('common:actions.view'), onClick: () => latest.current.goTo({ tab: 'done', sel: id }) } });
    }
  }, [view, runList, params.sel]);

  const readError = tab === 'sched' ? sched.error : desk.list.first.error;
  // agentd still has 派发任务与定时任务 off: nothing to list and nothing to create.
  const off = isPluginOff(readError);
  const listError = off ? null : readError;
  // A bare `sel` picks its tab only once the schedules and the rest of the list are read.
  const settling = !!params.sel && !params.tab && ((agentOn && sched.isPending) || !!desk.list.rest?.isPending);
  const loading = state === 'loading' || (!listError && (settling || (tab === 'sched' ? sched.isPending || rem.isPending : !desk.listReady)));
  const errText = listError instanceof TasksLoadError ? listError.reason : listError ? (failMessage(listError) ?? listError.message) : null;
  // A failed approvals or questions read lists none of them; 进行中 says so. A part whose plug-in is off has nothing to list.
  const pendFail = tab === 'run' && !listError ? (desk.pend.error ?? desk.pend.data?.failed ?? null) : null;
  const pendText = pendFail && !isPluginOff(pendFail) ? (pendFail instanceof TasksLoadError ? pendFail.reason : pendFail.message) : null;
  // A later page that failed leaves its rows out of 进行中 and 已完成.
  const restFail = tab !== 'sched' && !listError ? (desk.list.rest?.error ?? null) : null;
  const restText = restFail ? (restFail instanceof TasksLoadError ? restFail.reason : restFail.message) : null;
  const remText = tab === 'sched' && rem.error && !isPluginOff(rem.error) ? rem.error.message : null;
  const empty = !loading && !listError && !pendText && !restText && !remText && ids.length === 0 && reminders.length === 0 && (tab !== 'done' || !q.trim());

  const canPick = getBridge().capabilities.nativeFilePicker;
  const problem = draft ? problemOf(draft, canPick) : null;
  const dirty = draft != null && JSON.stringify(draft) !== base;
  const open = (d: EditDraft) => {
    setDraft(d);
    setBase(JSON.stringify(d));
    setNote(false);
    setReject(false);
  };
  const close = () => {
    setDraft(null);
    setLeave(null);
  };
  // 取消 and Esc hand focus to the new key that takes 取消's place; otherwise it falls to the page.
  const refocus = useRef(false);
  const dismiss = () => {
    refocus.current = true;
    close();
  };
  useEffect(() => {
    if (draft || !refocus.current) return;
    refocus.current = false;
    document.querySelector<HTMLElement>('[data-page="tasks"] [data-new]')?.focus();
  }, [draft]);
  // A changed draft is dropped only after the leave dialog says so.
  const guard = (next: () => void) => (dirty ? setLeave(() => () => {
    close();
    next();
  }) : next());
  // Leaving the selection drops the editor and any open note; `then` runs once it has been left.
  const goTo = (next: Parameters<typeof put>[0], then?: () => void) =>
    guard(() => {
      setDraft(null);
      setNote(false);
      setReject(false);
      put(next);
      then?.();
    });
  const openNew = (kind: CreateKind, title?: string) => {
    if (agentOn) guard(() => open(newDraft(kind, title)));
  };
  const chooseFolder = async () => {
    const h = await pickFolder(push);
    if (h && draft) setDraft({ ...draft, cwd: h });
  };
  const submit = async () => {
    if (!draft || problem || busy) return;
    setBusy(true);
    const sent = draft;
    // A draft changed or opened while the request was on its way stays open, and the selection stays with it.
    const untouched = () => latest.current.draft === sent || latest.current.draft === null;
    try {
      if (draft.when === 'now') {
        const r = await submitDraft(draft);
        push(t('page.dispatched', { label: r.label }));
        void desk.reload();
        if (untouched()) {
          close();
          put({ tab: 'run', sel: r.select });
        }
      } else {
        const body = schedulePayload(draft);
        const id = body ? await writes.save(draft.scheduleId, body) : null;
        if (id && untouched()) {
          close();
          put({ tab: 'sched', sel: id });
        }
      }
    } catch (e) {
      const text = dispatchFailText(e, draft.type);
      if (text !== null) push(text, { severity: 'danger' });
    } finally {
      setBusy(false);
    }
  };

  // `create=` (⌘N 派发任务, ⌘K) opens the editor once, then leaves the address.
  useEffect(() => {
    if (!params.create) return;
    openNew(params.create);
    put({ create: undefined });
  }, [params.create]);

  // F (补充说明 in the foot) opens the note of the task in the detail.
  const noteKey = !draft && !!task && !!view && canNote(task, view);
  const latest = useRef({ draft, dirty, note, reject, ids, sel, tab, agentOn, submit, openNew, goTo, noteKey });
  latest.current = { draft, dirty, note, reject, ids, sel, tab, agentOn, submit, openNew, goTo, noteKey };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const l = latest.current;
      if (e.defaultPrevented || overlayOpen()) return;
      const typing = isTyping(e.target);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n' && l.agentOn) {
        e.preventDefault();
        l.openNew(l.tab === 'sched' ? 'sched' : 'role');
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && l.draft && !e.isComposing) {
        e.preventDefault();
        void l.submit();
      } else if (e.key === 'Escape' && (l.draft || l.note || l.reject)) {
        // Esc leaves the editor (asking first when it was changed) or a note before it goes home; it never denies an approval.
        e.preventDefault();
        if (l.note) setNote(false);
        else if (l.reject) setReject(false);
        else if (l.dirty) setLeave(() => dismiss);
        else dismiss();
      } else if (e.key.toLowerCase() === 'f' && l.noteKey && !l.note && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setReject(false);
        setNote(true);
      } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && l.ids.length > 0) {
        e.preventDefault();
        const i = l.sel ? l.ids.indexOf(l.sel) : -1;
        const next = l.ids[Math.max(0, Math.min(l.ids.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (next) l.goTo({ sel: next }, () => requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-row="${CSS.escape(next)}"]`)?.focus()));
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Going to another page over a changed draft asks the same leave question.
  const blocked = useRef<((stay: boolean) => void) | null>(null);
  const shouldBlockFn = useCallback(({ current, next }: { current: { pathname: string }; next: { pathname: string } }) => {
    if (!latest.current.dirty || next.pathname === current.pathname) return false;
    return new Promise<boolean>((resolve) => {
      blocked.current = resolve;
      setLeave(() => () => {
        blocked.current = null;
        setDraft(null);
        setLeave(null);
        resolve(false);
      });
    });
  }, []);
  // Off while nothing is changed: a blocker makes every navigation wait a tick.
  useBlocker({ shouldBlockFn, enableBeforeUnload: false, disabled: !dirty });
  const keep = () => {
    blocked.current?.(true);
    blocked.current = null;
    setLeave(null);
  };

  // Stable, so a clock tick does not redraw every row.
  const pick = useCallback((id: string) => latest.current.goTo({ tab: latest.current.tab, sel: id }), []);
  const setTab = (t: string) => goTo({ tab: t as TasksTab, sel: undefined });
  const stopTasks = view && desk.stopIds ? view.tasks.filter((t) => desk.stopIds?.includes(t.id)) : [];
  const delSched = del ? scheds.find((s) => s.schedule_id === del) : undefined;
  const newKind: CreateKind = tab === 'sched' ? 'sched' : 'role';
  const newLabel = tab === 'sched' ? t('page.newSchedule') : t('common:actions.assignTask');
  // New tasks are told in the chat; with every chat plug-in off its key is locked and opens the first one's switch.
  const chatOff = routeOff(chatRoute, plugins);
  const chatPlugin = chatRoute.pluginsAny![0]!;
  const emptyText = chatOff && tab !== 'done' ? t(`page.emptyChatOff.${tab}`, { who, name: t(`plugins:${chatPlugin}`) }) : t(`page.empty.${tab}`, { who });
  // Coding sessions are one kind of row in 进行中 and 已完成; with 智能体会话 off that kind says 已关闭 over the list.
  const codeOff =
    plugins.personal_agent && !plugins.coding_sessions && tab !== 'sched' ? (
      <PowerState state="off" mode="block" title={t('plugins:coding_sessions')} reason={t('page.codeOff')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => go({ page: 'settings', group: 'perm', item: 'plugins.coding_sessions' }) }}>
        {null}
      </PowerState>
    ) : null;
  const agentOff = agentOn ? null : (
    <PowerState state="off" mode="block" title={t('plugins:personal_agent')} reason={t('page.agentOff')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => go(switchRoute('personal_agent')) }}>
      {null}
    </PowerState>
  );

  const listBody = loading ? (
    <div className={styles.scroll} data-g="listBody">
      <Skel rows={3} height={66} />
    </div>
  ) : (
    <div className={styles.scroll} data-list="" data-g="listBody">
      {codeOff}
      {agentOff}
      {errText && (
        <div className={styles.tipsR} role="alert">
          <Warn />
          <span>
            <b>{tab === 'sched' ? t('page.readFailed.sched') : t('page.readFailed.list')}</b>
            <small>{errText}</small>
          </span>
          <Btn size="sm" variant="ghost" onClick={() => void (tab === 'sched' ? sched.refetch() : desk.reload())}>
            {t('common:actions.retry')}
          </Btn>
        </div>
      )}
      {pendText && (
        <div className={styles.tipsR} role="alert">
          <Warn />
          <span>
            <b>{t('page.pendFailed')}</b>
            <small>{pendText}</small>
          </span>
          <Btn size="sm" variant="ghost" onClick={() => void desk.reload()}>
            {t('common:actions.retry')}
          </Btn>
        </div>
      )}
      {restText && (
        <div className={styles.tipsR} role="alert">
          <Warn />
          <span>
            <b>{t('page.restFailed')}</b>
            <small>{restText}</small>
          </span>
          <Btn size="sm" variant="ghost" onClick={() => void desk.reload()}>
            {t('common:actions.retry')}
          </Btn>
        </div>
      )}
      {remText && (
        <div className={styles.tipsR} role="alert">
          <Warn />
          <span>
            <b>{t('reminders.readFailed')}</b>
            <small>{remText}</small>
          </span>
          <Btn size="sm" variant="ghost" onClick={() => void rem.refetch()}>
            {t('common:actions.retry')}
          </Btn>
        </div>
      )}
      {groups.map((g, gi) => (
        <Group key={g.key} group={g} start={groups.slice(0, gi).reduce((n, x) => n + x.rows.length, 0)} selected={draft ? null : sel} onSelect={pick} />
      ))}
      {reminders.length > 0 && <ReminderGroup rows={reminders} start={ids.length} now={now} busy={remCancel.busy} onCancel={(c) => void remCancel.cancel(c)} />}
      {tab === 'done' && q.trim() && ids.length === 0 && (
        <Empty
          inline
          title={t('page.noMatch', { q: q.trim() })}
          action={
            <Btn size="sm" variant="text" onClick={() => setQ('')}>
              {t('common:actions.clear')}
            </Btn>
          }
        />
      )}
      {empty && <Empty inline title={emptyText} />}
      {tab === 'done' && hits.length > limit && (
        <span className={styles.more}>
          <Btn size="sm" variant="text" onClick={() => setLimit(limit + PAGE)}>
            {t('page.loadMore', { count: PAGE })}
          </Btn>
        </span>
      )}
    </div>
  );

  const detailBody = draft ? (
    <Editor draft={draft} onChange={setDraft} who={who} scopes={opts.data?.scopes} conversations={opts.data?.conversations} onRetry={retryOpts} canPick={canPick} onPickFolder={() => void chooseFolder()} problem={problem} now={now} goals={view?.goals.filter((g) => g.status === 'active').map((g) => ({ id: g.id, label: g.title }))} />
  ) : task && view && desk.actions ? (
    <TaskDetail key={task.id} task={task} desk={desk} who={who} convTitle={convTitle} note={note} onNote={setNote} reject={reject} onReject={setReject} focus={keyed ? (params.sel ?? undefined) : undefined} onOpenTurn={openTurn} board={params.board} />
  ) : item && desk.actions ? (
    <ItemDetail key={item.id} item={item} desk={desk} onOpenTurn={openTurn} onOpenTask={(id) => put({ tab: undefined, sel: id })} />
  ) : schedule ? (
    <ScheduleDetail
      key={schedule.schedule_id}
      s={schedule}
      now={now}
      scopes={opts.data?.scopes}
      onRetry={retryOpts}
      convTitle={convTitle}
      onToggle={(on) => writes.toggle(schedule, on)}
      onEdit={() => open(draftFromSchedule(schedule))}
      onDecline={() => setDel(schedule.schedule_id)}
      onOpenJob={(id) => put({ tab: undefined, sel: id })}
      lastStatus={view?.tasks.find((x) => x.id === `job:${schedule.last_job_id}`)?.status}
      onGoChat={(c) => go({ page: 'chat', conv: c })}
    />
  ) : (
    <div className={blank.empty} style={{ gridRow: '1 / -1' }}>
      {!loading && <Empty size="compact" title={errText ? '—' : params.sel && !sel ? t('page.pick.notFound') : tab === 'sched' ? t('page.pick.sched') : t('page.pick.task')} />}
    </div>
  );

  return (
    <div className={styles.page} data-page="tasks">
      <span className={styles.paper}>
        <Ground tone="paper" />
      </span>
      <EdgeDeco />
      <PageHeaderSlot
        tabs={<Tabs label={t('page.tabs.label')} keys={false} value={tab} onChange={setTab} tabs={tabList.map((x) => (x.id === 'run' && waiting ? { ...x, mark: t('page.tabs.waiting') } : x))} />}
      />
      {empty && !draft && !errText ? (
        <div className={`${blank.empty} ${blank.whole}`}>
          <span className={blank.big}>
            <TypeIcon kind={tab === 'sched' ? 'sched' : 'role'} />
          </span>
          {(agentOn || tab === 'done') && <b>{emptyText}</b>}
          {!agentOn && tab !== 'done' && <b>{t('page.emptyCode')}</b>}
          <span className={blank.shade} aria-hidden="true" />
          {!off && agentOn && tab !== 'done' && (
            <Btn variant="ghost" icon={chatOff ? 'lock' : 'send'} tip={chatOff} data-dormant={chatOff ? '' : undefined} onClick={() => go(chatOff ? switchRoute(chatPlugin) : { page: 'chat' })}>
              {t('page.openChat')}
            </Btn>
          )}
          {!off && agentOn && <NewButton label={newLabel} onClick={() => openNew(newKind)} />}
          {codeOff}
          {agentOff}
        </div>
      ) : (
        <>
          <ListCol label={t('page.list')}>
            {/* Grouped lists count per group; 历史记录 keeps its own line, so the search box stays put while hits come and go. */}
            {tab === 'done' && (
              <ListHead
                count={view ? ended.length : null}
                extra={
                  // Esc that clears the search stops here, so it does not also leave the editor or the note.
                  <span className={styles.search} onKeyDown={(e) => e.key === 'Escape' && q && e.stopPropagation()}>
                    <SearchField value={q} label={t('page.search.label')} placeholder={t('page.search.placeholder')} onChange={setQ} />
                  </span>
                }
              />
            )}
            {listBody}
          </ListCol>
          <div className={styles.vdiv} aria-hidden="true" />
          <DetailCol key={draft ? 'edit' : `${tab}:${sel ?? ''}`} label={t('common:actions.details')}>
            {detailBody}
          </DetailCol>
        </>
      )}
      {/* The foot bar under the list and the detail; nothing when it would be empty. */}
      <BottomBar
        empty={(empty || off) && !draft}
        newLabel={newLabel}
        onNew={agentOn ? () => openNew(newKind) : undefined}
        draft={draft}
        problem={problem}
        busy={busy}
        onCancel={() => (dirty ? setLeave(() => dismiss) : dismiss())}
        onSubmit={() => void submit()}
        task={task}
        desk={desk}
        dev={dev}
        schedule={schedule}
        onNote={() => setNote(true)}
        reject={reject}
        stopping={!!task && stopping.includes(task.id)}
        onReject={() => setReject(!reject)}
        onAgain={agentOn ? () => task && openNew(task.source === 'code' ? 'code' : 'role', task.source === 'code' ? '' : task.title) : undefined}
        onGoChat={(c) => go({ page: 'chat', conv: c })}
        onEdit={() => schedule && open(draftFromSchedule(schedule))}
        onRunNow={() => schedule && void writes.runNow(schedule)}
        runOff={scopeGone ? t('page.scopeGone') : scopeUnread ? t('page.scopeUnread') : null}
        runBusy={!!schedule && writes.running(schedule.schedule_id)}
        onDelete={() => schedule && setDel(schedule.schedule_id)}
      />
      <StopConfirm
        open={stopTasks.length > 0}
        target={stopTasks.length === 1 ? (stopTasks[0]?.title ?? '') : stopTasks.length}
        resume={resumeOf(stopTasks)}
        onCancel={() => desk.setStopIds(null)}
        onConfirm={() => {
          const stop = stopTasks.filter((t) => t.source !== 'ext').map((t) => t.id);
          desk.setStopIds(null);
          setStopping((s) => [...s, ...stop]);
          void desk.actions?.stopNow(stop).finally(() => setStopping((s) => s.filter((id) => !stop.includes(id))));
        }}
      />
      <Dialog
        open={delSched != null}
        danger
        title={t('page.deleteSchedule.title', { title: delSched?.title ?? '' })}
        onClose={() => setDel(null)}
        footer={
          <>
            <Btn variant="secondary" tail="close" kbd="esc" onClick={() => setDel(null)}>{t('common:actions.cancel')}</Btn>
            <Btn variant="danger" tail="del" onClick={() => { if (delSched) void writes.remove(delSched); if (del === sel) put({ tab: 'sched', sel: undefined }); setDel(null); }}>{t('common:actions.delete')}</Btn>
          </>
        }
      >
        <p>{t('page.deleteSchedule.body')}</p>
      </Dialog>
      <Dialog
        open={leave != null}
        title={t('page.leave.title')}
        onClose={keep}
        footer={
          <>
            <Btn variant="secondary" tail="close" kbd="esc" onClick={keep}>{t('page.leave.keep')}</Btn>
            <Btn variant="primary" onClick={() => leave?.()}>{t('page.leave.discard')}</Btn>
          </>
        }
      >
        <p>{t('page.leave.body')}</p>
      </Dialog>
    </div>
  );
}
