// 任务页（游戏任务面板）：页签 进行中 / 会话 / 定时 / 已完成，左列表右详情，底栏放对选中项的操作；地址里是 tab=、sel=。
// 新任务在对话里交代；派发任务与定时任务开着时，「定时」的新建打开定时任务的编辑器。「定时」先列提醒，能对话就有；只开智能体会话时没有。
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { gameClips, type GameClip } from '../../design/gameClips.generated';
import { useTranslation } from 'react-i18next';
import { useBlocker, useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import { appNow } from '../../bridge/clock';
import { useHotkeyLabels } from '../../shell/hotkeys';
import { useDeskConversations } from '../../data/conversations';
import { useKeptError } from '../../data/keptError';
import { canContinue, StopConfirm } from '../../features/task';
import { useDevMode } from '../../shell/devMode';
import { openChatDraft, openTaskChat } from '../../shell/chatInput';
import { jumpTo } from './actions';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { Confirm } from '../../shell/feedback';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { navigate as go } from '../../shell/nav';
import { isPluginOff, usePlugins } from '../../shell/plugins';
import { routeOff, switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { useAddFolder } from '../settings/useSettingsData';
import { Btn, Empty, focusNext, isTyping, overlayOpen, PageEmpty, ReadIssue, SearchField, Skel, Tabs, useKeepFocus } from '../../ui';
import { Ground, PowerState } from '../../ui/game';
import { isEnded, stateVisual, type Task } from '../../domain';
import type { Timed } from '../../domain/timed';
import { route as chatRoute } from '../chat/route';
import { useCharacters } from '../chat/useChatData';
import { BottomBar, canNote } from './Bottom';
import { codingGroups, codingLook, isCodingId, useCodingSessions } from './codingSessions';
import { draftOf, newDraft, payloadOf, problemOf, type EditDraft } from './draft';
import { Editor } from './Editor';
import { TypeIcon } from './Glyphs';
import { ItemDetail } from './ItemDetail';
import { Group, ListHead, ReminderGroup } from './List';
import { parseTasksParams, type TasksTab } from './params';
import { doneGroups, endedTasks, endState, matches, schedGroups, type RowGroup } from './rows';
import { ScheduleDetail } from './ScheduleDetail';
import { SessionDetail, SessionKeys } from './SessionDetail';
import { TaskDetail } from './TaskDetail';
import { useClipIn } from './motion';
import { convChoices, timeText, useScopeChoices, useTimed, useTimedWrites } from './timed';
import { useTaskDesk } from './useTaskDesk';
import styles from './Page.module.css';

/** 已完成 shows this many more per 再往前. */
const PAGE = 20;

function Col({ clip, className, g, label, children }: { clip: GameClip; className: string | undefined; g: string; label: string; children: ReactNode }) {
  const ref = useClipIn<HTMLElement>(clip);
  return (
    <section ref={ref} className={className} data-g={g} aria-label={label}>
      {children}
    </section>
  );
}

export function TasksPage() {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell', 'overview']);
  const keys = useHotkeyLabels();
  const plugins = usePlugins();
  // The route opens for AI 对话 alone, then 定时 holds the reminders and no schedules, and for 智能体会话 alone, then without 定时.
  const agentOn = plugins.personal_agent;
  const remindersOn = plugins.light_ai;
  const tabList = [
    { id: 'run', label: t('common:status.inProgress'), icon: 'g-task' as const },
    ...(plugins.coding_sessions ? [{ id: 'sessions', label: t('page.tabs.sessions'), icon: 'terminal' as const }] : []),
    ...(remindersOn ? [{ id: 'sched', label: t('page.tabs.sched'), icon: 'timer' as const }] : []),
    { id: 'done', label: t('common:nav.history'), icon: 'history' as const },
  ];
  const dev = useDevMode();
  const navigate = useNavigate();
  // A jump elsewhere keeps this page on screen under the new URL until the next page loads; only its own path's query counts.
  const [path] = useState(useRouterState({ select: (s) => s.location.pathname }));
  const search = useRouterState({ select: (s) => (s.location.pathname === path ? s.location.searchStr : '') });
  const params = useMemo(() => parseTasksParams(search), [search]);
  const router = useRouter();
  const show = (next: { tab?: TasksTab | undefined; sel?: string | undefined }) =>
    void navigate({ to: path, search: (prev: Record<string, unknown>) => ({ ...prev, ...next }), replace: true });
  const put = (next: Parameters<typeof show>[0]) => {
    // A decision's answer can come after the page is left.
    if (router.state.location.pathname === path) show(next);
  };

  const root = useRef<HTMLDivElement>(null);
  useKeepFocus(root);
  const [draft, setDraft] = useState<EditDraft | null>(null);
  const editor = useRef(0);
  const [base, setBase] = useState<EditDraft | null>(null);
  const [leave, setLeave] = useState<(() => void) | null>(null);
  const [note, setNote] = useState(false);
  const [doneQ, setDoneQ] = useState('');
  const [codingQ, setCodingQ] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const [del, setDel] = useState<string | null>(null);
  const [stopId, setStopId] = useState<Task['id'] | null>(null);
  const [stopping, setStopping] = useState<readonly Task['id'][]>([]);

  const chars = useCharacters();
  const who = (chars.data?.shown && chars.data.names[chars.data.shown]) || t('common:nav.operator');
  // What the detail shows, known only after the desk's rows are read; the feed asks for it per event.
  const shown = useRef<string | null>(null);
  const desk = useTaskDesk(() => shown.current, () => latest.current.tab, (id, keepNote) => {
    // 会话 keeps its session open when an approval of it is decided; 定时 lists nothing that is decided.
    if (latest.current.tab === 'sessions' || latest.current.tab === 'sched') return;
    if (!keepNote) setNote(false);
    // A bare `sel` picks the tab it belongs to now.
    put(id === null ? { sel: undefined } : { tab: undefined, sel: id });
  });
  const coding = useCodingSessions(plugins.coding_sessions);
  // Off, a read before stays unused.
  const codings = (plugins.coding_sessions && coding.data?.sessions) || [];
  const timed = useTimed(remindersOn);
  const writes = useTimedWrites();
  const scopes = useScopeChoices(agentOn);
  const addFolder = useAddFolder(agentOn && draft?.does === 'work', draft?.scopeId);
  const convs = useKeptError(useDeskConversations({ enabled: agentOn, staleTime: 30_000, select: convChoices }));
  const convTitle = (id: string) => convs.data?.find((c) => c.id === id)?.label ?? null;
  const view = desk.view;
  const now = desk.now;

  const ended = useMemo(() => (view ? endedTasks(view) : []), [view]);
  const hits = useMemo(() => ended.filter((t) => matches(t, doneQ.trim())), [ended, doneQ]);
  const scheds = (remindersOn && agentOn && timed.data?.work) || [];
  const allReminders = (remindersOn && timed.data?.reminders) || [];
  const entries = [...allReminders, ...scheds];
  // The task a note is being written to stays in the detail when it leaves the list: what the user typed would go with it.
  // Not once its plug-in is off: the words wait in `TaskDetail`.
  const noted = useRef<Task | null>(null);
  const listed = noted.current?.engine === null ? agentOn : agentOn || plugins.coding_sessions;
  const gone = note && view && listed && noted.current?.id === params.sel && !view.tasks.some((t) => t.id === params.sel) ? noted.current : null;
  const selEnded = gone ? isEnded(gone) : ended.some((t) => t.id === params.sel || (t.session_id !== null && t.session_id === params.sel));
  // A task picked in 进行中 that has ended since (stopped, done, failed) goes on in 已完成.
  const endedSel = params.tab === 'run' && selEnded && !desk.runs.some((g) => g.rows.some((r) => r.id === params.sel || r.keys?.includes(params.sel!)));
  // A bare `sel` picks the tab it belongs to.
  const tab: TasksTab = ((params.tab === 'sched' && !remindersOn) || (params.tab === 'sessions' && !plugins.coding_sessions) ? undefined : endedSel ? 'done' : params.tab)
    ?? (plugins.coding_sessions && isCodingId(params.sel) ? 'sessions' : entries.some((s) => s.id === params.sel) || (!params.sel && !agentOn && !plugins.coding_sessions) ? 'sched' : selEnded ? 'done' : 'run');
  const [q, setQ] = tab === 'sessions' ? [codingQ, setCodingQ] : [doneQ, setDoneQ];
  const groups: RowGroup[] = useMemo(() => {
    if (tab === 'sched') return schedGroups(scheds, now);
    if (tab === 'sessions') return codingGroups(codings, q.trim(), now);
    if (!view) return [];
    if (tab === 'run') return desk.runs;
    return doneGroups(hits.slice(0, limit), now);
  }, [tab, scheds, codings, q, view, desk.runs, hits, limit, now]);
  const reminders = tab === 'sched' ? allReminders : [];
  const ids = [...reminders.map((r) => r.id), ...groups.flatMap((g) => g.rows.map((r) => r.id))];
  // A `sel` naming an open item, or the session she works in, picks the row that holds it.
  const inSession = params.sel && view?.tasks.find((t) => t.session_id === params.sel)?.id;
  const keyed = params.sel && !ids.includes(params.sel) ? groups.flatMap((g) => g.rows).find((r) => r.keys?.includes(params.sel!) || r.id === inSession)?.id : undefined;
  // An explicit `sel` that is not in the tab selects nothing; the detail says so. 会话 and 已完成 know it past the search and the page shown.
  const sel = params.sel ? (keyed ?? (gone || ids.includes(params.sel) || (tab === 'sessions' && codings.some((s) => s.id === params.sel)) ? params.sel : tab === 'done' && selEnded ? (inSession ?? params.sel) : null)) : (groups[0]?.rows[0]?.id ?? ids[0] ?? null);
  const task = tab !== 'sched' && sel ? (view?.tasks.find((t) => t.id === sel) ?? gone) : null;
  shown.current = sel;
  noted.current = task;
  // The page's own pick of a first row would move on to another one when the list changes.
  const pin = () => {
    if (!params.sel && sel) put({ tab, sel });
  };
  // The sessions take other places as they work: the one shown stays.
  useEffect(() => {
    if (tab === 'sessions') pin();
  }, [tab, params.sel, sel]);
  const openNote = () => {
    setNote(true);
    pin();
  };
  const item = tab === 'run' && sel && !task ? (view?.pending.find((p) => p.id === sel) ?? null) : null;
  const openTurn = dev ? (turn: string) => go({ page: 'diag', tab: 'turns', turn }) : undefined;
  const schedule = tab === 'sched' && sel ? (entries.find((s) => s.id === sel) ?? null) : null;
  const session = tab === 'sessions' && sel ? (codings.find((s) => s.id === sel) ?? null) : null;
  const lastJob = schedule ? view?.tasks.find((x) => x.id === schedule.last_job_id) : undefined;
  const waiting = desk.runs.some((g) => g.key === 'wait');
  // 立即运行 waits only on what blocks it now: a scope no longer in force or not read, not the last run's error.
  const scopeGone = !!schedule?.scope_id && !!scopes.data && !scopes.data.some((x) => x.id === schedule.scope_id);
  const scopeUnread = !!schedule?.scope_id && !scopes.data && scopes.isError;

  // A row that leaves 进行中 failed says so once, unless `sel` names it: only then does the detail follow it to 已完成.
  // So does a task created since the page opened that is failed when first read; older ones a later page brings in do not.
  const running = useRef<ReadonlySet<string> | null>(null);
  const known = useRef<ReadonlySet<string>>(new Set());
  const [opened] = useState(appNow);
  useEffect(() => {
    if (!view) return;
    const was = running.current;
    const ids = new Set(desk.runs.flatMap((g) => g.rows.map((r) => r.id)));
    running.current = ids;
    const seen = known.current;
    known.current = new Set(view.tasks.map((x) => x.id));
    const fresh = was ? view.tasks.flatMap((x) => (!seen.has(x.id) && x.created_at >= opened ? [x.id] : [])) : [];
    for (const id of [...(was ?? []), ...fresh]) {
      const failed = ids.has(id) || id === params.sel ? undefined : view.tasks.find((x) => x.id === id && x.state === 'failed');
      if (failed) toast(t('page.failedNotice', { title: failed.title }), { severity: 'danger', action: { label: t('common:actions.view'), onClick: () => latest.current.goTo({ tab: 'done', sel: id }) } });
    }
  }, [view, desk.runs, params.sel]);

  const readError = tab === 'sched' ? timed.error : tab === 'sessions' ? coding.error : desk.list.first.error;
  // agentd still has 派发任务与定时任务 off: nothing to list and nothing to create.
  const off = isPluginOff(readError);
  const listError = off ? null : readError;
  // A bare `sel` picks its tab only once the schedules and the rest of the list are read.
  const settling = !!params.sel && !params.tab && (timed.isLoading || coding.isLoading || !!desk.list.rest?.isPending);
  const loading = !readError && (settling || (tab === 'sched' ? timed.isPending : tab === 'sessions' ? coding.isPending
    : !desk.listReady || (ids.length === 0 && ((tab === 'run' && desk.pend.isLoading) || !!desk.list.rest?.isLoading))));
  // A failed approvals or questions read lists none of them, and a later page that failed leaves its rows out: the list says so.
  const halfRead = desk.pend.data?.failed;
  const pend = halfRead && !desk.pend.error ? { ...desk.pend, status: 'error' as const, error: halfRead } : desk.pend;
  const pendError = tab === 'run' && !listError ? pend.error : null;
  const restError = (tab === 'run' || tab === 'done') && !listError ? desk.list.rest?.error : null;
  const unread = [listError, pendError, restError].some((e) => e && !isPluginOff(e));
  const reading = coding.data?.reading ?? 'on';
  const readNote = reading === 'on' ? null : t(`coding.reading.${reading}`);
  const noMatch = (tab === 'done' || (tab === 'sessions' && !readNote)) && !!q.trim();
  const empty = !loading && !unread && ids.length === 0 && !noMatch;
  // What is being typed stays on the page when the list becomes empty.
  const blank = empty && !draft && !gone;

  const problem = draft ? problemOf(draft, now) : null;
  const dirty = draft != null && JSON.stringify(draft) !== JSON.stringify(base);
  const open = (d: EditDraft) => {
    editor.current++;
    setDraft(d);
    setBase(d);
    setNote(false);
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
  const goTo = (next: Parameters<typeof show>[0], then?: () => void) =>
    guard(() => {
      setDraft(null);
      setNote(false);
      show(next);
      then?.();
    });
  const addScope = async () => {
    const scope = await addFolder(toast);
    if (scope) setDraft((d) => d && { ...d, scopeId: scope.scope_id });
  };
  const submit = async () => {
    if (!draft || !base || problem || busy) return;
    setBusy(true);
    const session = editor.current;
    const body = payloadOf(draft, base, edited);
    const id = await writes.save(draft.id, draft.title.trim(), body);
    setBusy(false);
    if (!id || !root.current || session !== editor.current || !latest.current.draft) return;
    if (latest.current.draft === draft && !latest.current.leave) {
      close();
      put({ tab: 'sched', sel: id });
    } else {
      // Keep edits made in flight. The next save updates this entry and preserves an unchanged one-off time.
      const was = draft.trig === 'once' ? body.at ?? draft.was : null;
      setBase({ ...draft, id, was });
      setDraft((d) => d && { ...d, id, was });
    }
  };

  // F (补充说明 in the foot) opens the note of the task in the detail.
  const noteKey = !draft && !!task && canNote(task);
  const latest = useRef({ draft, dirty, leave, note, ids, sel, tab, submit, goTo, noteKey, openNote });
  latest.current = { draft, dirty, leave, note, ids, sel, tab, submit, goTo, noteKey, openNote };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const l = latest.current;
      if (e.defaultPrevented || overlayOpen()) return;
      const typing = isTyping(e.target);
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && l.draft && !e.isComposing) {
        e.preventDefault();
        void l.submit();
      } else if (e.key === 'Escape' && (l.draft || l.note)) {
        // Esc leaves the editor (asking first when it was changed) or a note before it goes home; it never denies an approval.
        e.preventDefault();
        if (l.note) setNote(false);
        else if (l.dirty) setLeave(() => dismiss);
        else dismiss();
      } else if (e.key.toLowerCase() === 'f' && l.noteKey && !l.note && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        l.openNote();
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
  const stopTask = view?.tasks.find((t) => t.id === stopId);
  const cancel = (c: Timed, e: MouseEvent) => {
    // The second click of a double click may land on the entry that took this one's place.
    if (e.detail > 1 || writes.busy(c.id)) return;
    void writes.cancel(c);
    if (c.id === sel) put({ tab: 'sched', sel: undefined });
  };
  const delSched = del ? scheds.find((s) => s.id === del) : undefined;
  const edited = entries.find((s) => s.id === draft?.id);
  const keptTime = edited && draftOf(edited).trig === 'kept' ? timeText(edited) : null;
  const newKey = tab === 'sched' ? (
    <Btn variant="ghost" size="lg" go data-new="" onClick={() => open(newDraft(agentOn ? 'work' : 'tell', now))}>
      {t(agentOn ? 'page.newSchedule' : 'page.newReminder')}
    </Btn>
  ) : tab === 'sessions' || !agentOn ? null : (
    <Btn variant="ghost" size="lg" go kbd={keys.hk_new} onClick={() => openTaskChat()}>
      {t('common:actions.assignTask')}
    </Btn>
  );
  // New tasks are told in the chat; with every chat plug-in off its key is locked and opens the first one's switch.
  const chatOff = routeOff(chatRoute, plugins);
  const chatPlugin = chatRoute.pluginsAny![0]!;
  const allowKey = reading === 'not_allowed' && (
    <Btn variant="ghost" onClick={() => go(switchRoute('coding_sessions'))}>
      {t('common:actions.goToSettings')}
    </Btn>
  );
  const emptyOf = tab === 'sched' && !agentOn ? 'reminders' : tab;
  const emptyTitle = emptyOf === 'sessions' ? (readNote ?? t(params.sel ? 'coding.gone' : 'coding.empty')) : t(`page.emptyTitle.${emptyOf}`);
  const emptyHow =
    emptyOf === 'sessions'
      ? params.sel || readNote ? undefined : t('coding.emptyHow')
      : emptyOf === 'run' && !agentOn ? t('page.empty.code')
      : t(`page.empty.${emptyOf}`, { who });
  // Coding sessions are one kind of row in 进行中 and 已完成; with 智能体会话 off that kind says 已关闭 over the list.
  const codeOff =
    plugins.personal_agent && !plugins.coding_sessions && tab !== 'sched' ? (
      <PowerState state="off" mode="block" title={t('plugins:coding_sessions')} reason={t('page.codeOff')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => go({ page: 'features', item: 'plugins.coding_sessions' }) }}>
        {null}
      </PowerState>
    ) : null;
  const agentOff = agentOn || tab === 'sessions' ? null : (
    <PowerState state="off" mode="block" title={t('plugins:personal_agent')} reason={t('page.agentOff')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => go(switchRoute('personal_agent')) }}>
      {null}
    </PowerState>
  );

  const untold = !!listError && ids.length === 0;
  const listBody = loading || untold ? (
    <div className={styles.scroll} data-g="listBody">
      <Skel rows={3} height={66} still={untold} />
    </div>
  ) : (
    <div className={styles.scroll} data-g="listBody">
      {codeOff}
      {tab !== 'sched' && agentOff}
      {reminders.length > 0 && <ReminderGroup rows={reminders} now={now} busy={writes.busy} selected={draft ? null : sel} onSelect={pick} onCancel={cancel} />}
      {groups.map((g, gi) => (
        <Group key={g.key} group={g} start={groups.slice(0, gi).reduce((n, x) => n + x.rows.length, reminders.length)} selected={draft ? null : sel} onSelect={pick} />
      ))}
      {tab === 'sched' && agentOff}
      {noMatch && ids.length === 0 && (
        <Empty
          inline
          title={t(tab === 'done' ? 'page.noMatch' : 'coding.noMatch', { q: q.trim() })}
          action={
            <Btn size="sm" variant="text" onClick={() => setQ('')}>
              {t('common:actions.clear')}
            </Btn>
          }
        />
      )}
      {empty && <Empty inline title={emptyTitle} />}
      {tab === 'done' && hits.length > limit && (
        <span className={styles.more}>
          <Btn size="sm" variant="text" onClick={() => setLimit(limit + PAGE)}>
            {t('page.loadMore', { count: PAGE })}
          </Btn>
        </span>
      )}
    </div>
  );

  const jump = () => {
    const { agent, title } = codingLook(session!, now);
    void jumpTo({ id: session!.id, agent, title });
  };
  const detailBody = draft ? (
    <Editor draft={draft} dirty={dirty} onChange={setDraft} scopes={scopes.data ?? (scopes.isError ? null : undefined)} conversations={convs.data ?? (convs.isError ? null : undefined)} onAddScope={() => void addScope()} problem={problem} canWork={agentOn} now={now} kept={keptTime} />
  ) : task && view && desk.actions ? (
    <TaskDetail key={task.id} task={task} desk={desk} who={who} convTitle={convTitle} note={note} onWrite={pin} onNote={openNote} focus={keyed ? (params.sel ?? undefined) : undefined} onOpenTurn={openTurn} />
  ) : item && desk.actions ? (
    <ItemDetail key={item.id} item={item} desk={desk} onOpenTurn={openTurn} />
  ) : session ? (
    <SessionDetail key={session.id} s={session} desk={desk} onJump={jump} />
  ) : schedule ? (
    <ScheduleDetail
      key={schedule.id}
      s={schedule}
      now={now}
      scopes={scopes.data ?? (scopes.isError ? null : undefined)}
      convTitle={convTitle}
      onToggle={(on) => writes.toggle(schedule, on)}
      onEdit={() => open(draftOf(schedule))}
      onOpenJob={(id) => put({ tab: undefined, sel: id })}
      lastStatus={lastJob && (isEnded(lastJob) ? endState(lastJob).text : stateVisual(lastJob.state).label)}
      onGoChat={(c) => go({ page: 'chat', conv: c })}
    />
  ) : (
    <div className={styles.blank}>
      {!loading && !listError && (tab !== 'sched' || agentOn || params.sel) && <Empty size="compact" title={params.sel && !sel ? t(tab === 'sessions' ? 'coding.gone' : 'page.pick.notFound') : tab === 'sched' ? t('page.pick.sched') : t('page.pick.task')} />}
    </div>
  );

  return (
    <div ref={root} className={styles.page} data-page="tasks">
      {tab === 'sched' ? (
        <>
          <ReadIssue q={timed} what={t(agentOn ? 'reads.sched' : 'reads.reminders')} />
          <ReadIssue q={scopes} what={t('reads.options')} />
          <ReadIssue q={convs} what={t('reads.options')} />
        </>
      ) : tab === 'sessions' ? (
        <>
          <ReadIssue q={coding} what={t('reads.sessions')} />
          <ReadIssue q={pend} what={t('reads.pend')} onRetry={desk.reload} />
          <ReadIssue q={timed} what={t('reads.reminders')} />
        </>
      ) : (
        <>
          <ReadIssue q={desk.list.first} what={t('reads.list')} onRetry={desk.reload} />
          {tab === 'run' && !listError && <ReadIssue q={pend} what={t('reads.pend')} onRetry={desk.reload} />}
          {desk.list.rest && !listError && <ReadIssue q={desk.list.rest} what={t('reads.rest')} onRetry={desk.reload} />}
        </>
      )}
      <span className={styles.paper}>
        <Ground tone="paper" />
      </span>
      <EdgeDeco />
      <PageHeaderSlot
        tabs={<Tabs label={t('page.tabs.label')} value={tab} onChange={setTab} tabs={tabList.map((x) => (x.id === 'run' && waiting ? { ...x, mark: t('page.tabs.waiting') } : x))} />}
      />
      {blank ? (
        <PageEmpty
          mark={<TypeIcon kind={tab === 'sched' ? 'sched' : 'role'} />}
          {...((agentOn || tab !== 'run' || plugins.coding_sessions) && { title: emptyTitle, desc: emptyHow })}
        >
          {tab === 'sessions' && allowKey}
          {!off && (tab === 'sched' || (agentOn && tab === 'run')) && (
            <Btn variant="ghost" icon="send" onClick={() => (agentOn ? openTaskChat() : openChatDraft(''))}>
              {t('page.openChat')}
            </Btn>
          )}
          {!off && tab !== 'run' && newKey}
          {codeOff}
          {agentOff}
        </PageEmpty>
      ) : (
        <>
          <Col clip={gameClips.missionIn} className={styles.list} g="list" label={t('page.list')}>
            {/* Grouped lists count per group; 历史记录 keeps its own line, so the search box stays put while hits come and go. */}
            {(tab === 'done' || tab === 'sessions') && (
              <ListHead
                count={tab === 'sessions' ? (coding.data ? codings.length : null) : view ? ended.length : null}
                extra={
                  // Esc that clears the search stops here, so it does not also leave the editor or the note.
                  <span className={styles.search} onKeyDown={(e) => e.key === 'Escape' && q && e.stopPropagation()}>
                    <SearchField key={tab} value={q} label={t(tab === 'done' ? 'page.search.label' : 'coding.search.label')} placeholder={t(tab === 'done' ? 'page.search.placeholder' : 'coding.search.placeholder')} findKey onChange={setQ} />
                  </span>
                }
              />
            )}
            {listBody}
          </Col>
          <div className={styles.vdiv} aria-hidden="true" />
          <Col key={draft ? 'edit' : (sel ?? '')} clip={gameClips.missionInfoIn} className={styles.detail} g="body" label={t('common:actions.details')}>
            {detailBody}
          </Col>
        </>
      )}
      {/* The foot bar under the list and the detail; nothing when it would be empty. */}
      <BottomBar
        empty={blank || (off && !draft)}
        newKey={newKey}
        draft={draft}
        problem={problem}
        busy={busy}
        onCancel={() => (dirty ? setLeave(() => dismiss) : dismiss())}
        onSubmit={() => void submit()}
        task={task}
        desk={desk}
        dev={dev}
        schedule={schedule}
        sessionKeys={session && (
          <SessionKeys
            key={session.id}
            s={session}
            now={now}
            onJump={jump}
            onAsk={(words) => (chatOff ? go(switchRoute(chatPlugin)) : openChatDraft(words))}
            askOff={chatOff}
            reminders={remindersOn ? timed.data?.reminders : undefined}
            writes={writes}
          />
        )}
        onStop={() => setStopId(task?.id ?? null)}
        onNote={openNote}
        stopping={!!task && stopping.includes(task.id)}
        onGoChat={(c) => go({ page: 'chat', conv: c })}
        onEdit={() => schedule && open(draftOf(schedule))}
        onRunNow={() => schedule && void writes.runNow(schedule)}
        runOff={scopeGone ? t('page.scopeGone') : scopeUnread ? t('page.scopeUnread') : null}
        runBusy={!!schedule && writes.busy(schedule.id)}
        onDelete={(e) => schedule && (schedule.does === 'work' ? e.detail < 2 && setDel(schedule.id) : cancel(schedule, e))}
      />
      <StopConfirm
        open={!!stopTask}
        target={stopTask?.title ?? ''}
        resume={!!stopTask && canContinue(stopTask)}
        onCancel={() => setStopId(null)}
        onConfirm={() => {
          if (!stopTask) return;
          setStopId(null);
          setStopping((s) => [...s, stopTask.id]);
          void desk.actions?.stopNow(stopTask).finally(() => setStopping((s) => s.filter((id) => id !== stopTask.id)));
        }}
      />
      {delSched && (
        <Confirm
          danger
          tail="del"
          title={t('page.deleteSchedule.title', { title: delSched.text })}
          note={t('page.deleteSchedule.body')}
          confirmLabel={t('common:actions.delete')}
          onCancel={() => setDel(null)}
          onConfirm={() => {
            void writes.remove(delSched);
            if (del === sel) put({ tab: 'sched', sel: undefined });
            setDel(null);
            focusNext('[data-page="tasks"] [data-row][aria-pressed="true"]');
          }}
        />
      )}
      {leave && <Confirm title={t('page.leave.title')} note={t('page.leave.body')} cancelLabel={t('page.leave.keep')} confirmLabel={t('page.leave.discard')} onCancel={keep} onConfirm={leave} />}
    </div>
  );
}
