// 每日简报：页头是日期翻页和四个页签（总览 / 角色 / 时间 / 明细），两者写在地址的 tab= 和 date= 里；统计读 GET /brief/day，各列表读原有接口，常用操作在外壳底部操作条。
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { getBridge } from '../../bridge';
import { get } from '../../bridge/agentd';
import { useRuntimePublic } from '../../data/runtime';
import { dayKey, effectiveState, formatClock, sortPending } from '../../domain';
import type { WireSchedule } from '../../domain/schedules';
import { intlLocale } from '../../i18n';
import { IconBtn, Menu, Btn, PageIssues, Region, Tabs, type IconName, type MenuItem } from '../../ui';
import { PowerState, StatusLamp } from '../../ui/game';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { usePlugins } from '../../shell/plugins';
import { useToast } from '../../shell/toast';
import { ActionBand } from './ActionBand';
import { readBriefDay } from './briefDay';
import { runRows } from './briefModel';
import { usePins, type BriefTab, type BriefTabProps } from './briefTabs';
import { EpisodeSheet, SummarySheet } from './DayTimeline';
import { DetailTab } from './DetailTab';
import { HerTab } from './HerTab';
import { clock } from './load';
import { loadBrief } from './loadBrief';
import { useGo, useNow } from './nav';
import { ErrorSheet, OverviewTab } from './OverviewTab';
import { PauseReadout } from './PauseReadout';
import { PendingSection } from './PendingSection';
import { QuietDialog } from './QuietDialog';
import { RunningSection } from './RunningSection';
import { parseTodayParams } from './today';
import { TimeTab } from './TimeTab';
import { useOverview } from './useOverview';
import { useOverviewActions } from './useOverviewActions';
import { useToday } from './useToday';
import styles from './Page.module.css';

const TABS: Array<{ id: BriefTab; icon: IconName }> = [
  { id: 'ov', icon: 'grid' },
  { id: 'char', icon: 'user' },
  { id: 'tm', icon: 'clock' },
  { id: 'dt', icon: 'data' },
];
/** Default day pager cap when retention is 'keep' or not yet loaded. */
const DEFAULT_BACK = 90;

/** `YYYY-MM-DD` moved by `n` local days. */
function shift(date: string, n: number): string {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  return dayKey(new Date(y, m - 1, d + n).getTime());
}

export function OverviewPage() {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { state, demo, still } = useDemo();
  const dev = useDevMode();
  const go = useGo();
  const toast = useToast();
  const ov = useOverview(demo, state);
  const { q, reads, data: snap, brief, activeRuns, lost } = ov;
  const now = useNow(snap.now, still);
  const a = useOverviewActions(snap, now, go, toast, () => void q.refetch());
  const loading = !q.data;
  const offline = !!q.data && snap.connection !== 'connected';
  // A failed refresh keeps the last data; its section tags the time it was read.
  const stale = !!q.data && (q.isError || offline);
  const lostText = t(snap.connection === 'unauthorized' ? 'page.lostUnauthorized' : 'page.lostNoResponse');
  // A jump elsewhere keeps this page on screen under the new URL until the next page loads; only its own path's query counts.
  const [path] = useState(useRouterState({ select: (s) => s.location.pathname }));
  const search = useRouterState({ select: (s) => (s.location.pathname === path ? s.location.searchStr : '') });
  const params = useMemo(() => parseTodayParams(search), [search]);
  const [ep, setEp] = useState<string | null>(null);
  useEffect(() => setEp(params.ep), [params]);

  const retention = useRuntimePublic({ demo: demo === 'kernel-off' ? 'logged-out' : null, select: (r) => r.history_retention }).data;
  const back = retention === '7d' ? 6 : retention === '30d' ? 29 : DEFAULT_BACK;
  const url = new URLSearchParams(search);
  const today = dayKey(clock());
  const asked = url.get('date');
  // A linked session summary keeps its day: agentd keeps those past the retention, and answers /brief/day back to 90 days.
  const reach = params.sum ? DEFAULT_BACK : back;
  const date = asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked >= shift(today, -reach) && asked <= today ? asked : today;
  const isToday = date === today;
  const navigate = useNavigate();
  const put = (next: { tab?: BriefTab; date?: string }) =>
    void navigate({ to: path, search: (prev: Record<string, unknown>) => ({ ...prev, ...next }), replace: true });
  const dayQ = useQuery({ queryKey: ['brief', 'day', date], queryFn: () => readBriefDay(date), enabled: state !== 'loading' });
  const [pins, setPins] = usePins();
  const timeOn = dayQ.data?.focus.enabled ?? true;
  const tabLabel = { ov: t('common:nav.overview'), char: t('common:nav.operator'), tm: t('page.tabTime'), dt: t('common:nav.breakdown') };
  const tabs = TABS.filter((x) => x.id !== 'tm' || timeOn).map((x) => ({ ...x, label: tabLabel[x.id] }));
  const tab = tabs.find((x) => x.id === url.get('tab'))?.id ?? 'ov';

  const todayReads = useToday(ov, demo, state, date, now);
  // The Time tab opens the URL's `sum` itself; with Screen Awareness off it has no Time tab, so it opens here.
  const [sum, setSum] = useState<string | null>(null);
  useEffect(() => setSum(params.sum), [params.sum]);
  const sumRow = timeOn ? null : (todayReads.summaries.find((r) => r.id === sum) ?? null);
  // Another day's conversations; the same query useToday reads for that day.
  const pastQ = useQuery({
    queryKey: ['today', demo, 'brief', date],
    queryFn: () => loadBrief(new Date(`${date}T12:00:00`).getTime()),
    enabled: state !== 'loading' && !isToday,
  });
  const pending = useMemo(() => sortPending(snap.pending.filter((p) => !p.resolved && !a.decided[p.id])), [snap, a.decided]);
  const { setDecided, setLast } = a;
  useEffect(() => {
    // `decided` demo: the focus approval was just approved here, so the next item is in focus.
    if (demo !== 'decided' || !q.data) return;
    const first = sortPending(snap.pending)[0];
    if (!first) return;
    const r = { id: first.id, title: first.title, text: t('act.approved'), at: snap.now };
    setDecided({ [first.id]: r });
    setLast(r);
  }, [demo, q.data, snap, setDecided, setLast, t]);
  const run = useMemo(() => runRows(snap, brief?.convs ?? []), [snap, brief]);
  const plugins = usePlugins();
  // 在做 lists 派发任务与定时任务's role tasks and 智能体会话's sessions; with both off it shows 已关闭.
  const runningOn = plugins.personal_agent || plugins.coding_sessions;
  const schedQ = useQuery({
    queryKey: ['overview', demo, 'schedules'],
    queryFn: () => get<{ schedules: WireSchedule[] }>('/schedules'),
    enabled: state !== 'loading' && plugins.personal_agent,
    staleTime: 30_000,
  });
  const schedulesCount = state === 'empty' ? 0 : (schedQ.data?.schedules ?? []).filter((s) => s.enabled).length;

  const [quietCustom, setQuietCustom] = useState(false);
  const dnd: MenuItem[] = [
    { kind: 'item', label: t('dnd.min30'), onSelect: () => a.onPause('quiet', 30) },
    { kind: 'item', label: t('dnd.hour1'), onSelect: () => a.onPause('quiet', 60) },
    { kind: 'item', label: t('dnd.morning'), onSelect: () => a.onPause('quiet', null) },
    { kind: 'item', label: t('dnd.custom'), onSelect: () => setQuietCustom(true) },
    { kind: 'item', label: t('dnd.meeting'), checked: a.pause.meeting, onSelect: () => a.onPause('meeting', null) },
    { kind: 'sep' },
    { kind: 'item', label: t('dnd.pauseObserve'), hint: t('dnd.now'), onSelect: () => a.onPause('observe', 60) },
  ];
  const paused = a.pause.paused_until != null || a.pause.quiet_until != null || a.pause.meeting;
  const [, mm = 0, dd = 0] = date.split('-').map(Number);
  const day0 = new Date(`${date}T00:00:00`).getTime();
  const day1 = new Date(`${shift(date, 1)}T00:00:00`).getTime();
  const inDay = (t: number) => t >= day0 && t < day1;

  const dayConvs = isToday ? brief?.convs : pastQ.data?.convs;
  const [errs, setErrs] = useState(false);
  const her = { open: () => put({ tab: 'char' }), to: snap.character.name ? t('links.her', { name: snap.character.name }) : t('links.herNoName') };
  const links: BriefTabProps['links'] = {
    done: { open: () => go({ page: 'tasks', tab: 'done' }), to: t('links.done') },
    err: { open: () => setErrs(true), to: t('links.err') },
    turn: { open: () => go(dayConvs?.[0] ? { page: 'chat', conv: dayConvs[0].id } : { page: 'chat' }), to: t('links.turn') },
    line: her,
    say: her,
    motion: her,
    touch: her,
    voice: her,
    ...(timeOn && { fg: { open: () => put({ tab: 'tm' }), to: t('links.fg') } }),
    mem: { open: () => go({ page: 'memory', view: 'about' }), to: t('links.mem') },
    ...(dev && { cost: { open: () => go({ page: 'diag', tab: 'flow', item: 'usage' }), to: t('links.cost') } }),
    code: { open: () => go({ page: 'tasks' }), to: t('links.code') },
  };
  const tabProps = (d: BriefTabProps['day']): BriefTabProps => ({
    day: d, pins, onPins: setPins, go: (t) => put({ tab: t }), links,
    dayTimeline: { q: todayReads.timeline, summaries: todayReads.summaries, now, sum: params.sum },
  });
  const body = (d: BriefTabProps['day']) => {
    if (tab === 'char') return <HerTab {...tabProps(d)} />;
    if (tab === 'tm') return <TimeTab {...tabProps(d)} />;
    if (tab === 'dt') return <DetailTab {...tabProps(d)} />;
    return (
      <OverviewTab
        {...tabProps(d)}
        isToday={isToday}
        line={todayReads.dayLine}
        pending={
          <PendingSection
            q={q}
            items={pending}
            now={now}
            at={snap.now}
            still={still}
            sessions={snap.sessions}
            receipt={a.last && a.decided[a.last.id] ? a.last : null}
            go={go}
            onApprove={a.onApprove}
            onAnswer={a.onAnswer}
            onReply={a.onReply}
            onJumpSession={a.onJumpSession}
          />
        }
        running={
          runningOn ? (
            <RunningSection
              q={reads.running}
              rows={run.rows}
              convs={run.convs}
              code={plugins.coding_sessions ? run.code : undefined}
              activeRuns={activeRuns}
              now={now}
              lost={lost}
              go={go}
              schedules={plugins.personal_agent ? schedulesCount : undefined}
              onJumpSession={a.onJumpSession}
            />
          ) : (
            <PowerState
              state="off"
              mode="block"
              title={t('common:status.inProgress')}
              reason={t('page.runningOff')}
              action={{ label: t('common:actions.turnOnInSettings'), onClick: () => go({ page: 'settings', group: 'perm', item: 'plugins.personal_agent' }) }}
              more={
                <Btn variant="ghost" size="sm" onClick={() => go({ page: 'settings', group: 'privacy', item: 'plugins.coding_sessions' })}>
                  {t('plugins:coding_sessions')}
                </Btn>
              }
            >
              {null}
            </PowerState>
          )
        }
        done={
          q.data
            ? snap.tasks
                .filter((t) => t.source !== 'ext' && inDay(t.updated_at))
                .map((t) => ({ task: t, eff: effectiveState(t, snap) }))
                .filter((x) => x.eff === 'done' || x.eff === 'failed')
                .sort((x, y) => y.task.updated_at - x.task.updated_at)
                .map((x) => ({ task: x.task, failed: x.eff === 'failed' }))
            : undefined
        }
        convs={dayConvs}
        reminders={snap.reminders.filter((r) => inDay(r.due_at)).sort((x, y) => x.due_at - y.due_at)}
        onTask={(id) => go({ page: 'tasks', sel: id })}
        goPage={go}
      />
    );
  };

  const content = (
    <>
      {paused && (
        <div className={styles.pauses}>
          {a.pause.paused_until != null && <PauseReadout kind={t('pause.observe')} until={a.pause.paused_until} now={now} onResume={() => a.onResume('observe')} />}
          {a.pause.quiet_until != null && <PauseReadout kind={t('pause.quiet')} until={a.pause.quiet_until} now={now} onResume={() => a.onResume('quiet')} />}
          {a.pause.meeting && <PauseReadout kind={t('pause.meeting')} until={null} now={now} onResume={() => a.onResume('meeting')} />}
        </div>
      )}
      <Region q={dayQ} what={t('common:nav.dailyReport')} reserve={{ height: 480 }} skel="cards">
        {body}
      </Region>
    </>
  );
  const reread = () =>
    void q.refetch().then((result) => {
      if (result.isSuccess && result.data.connection === 'connected') toast(t('page.refreshed'));
      else toast(t('page.stillOffline'), { severity: 'warning' });
    });
  const restart = () =>
    void getBridge().supervisor.restart('agentd').then(
      () => toast(t('page.restarting')),
      () => toast(t('page.restartFailed'), { severity: 'danger' }),
    );

  return (
    <div className={styles.page} data-page="overview">
      <PageHeaderSlot
        tabs={<Tabs label={t('page.tabsLabel')} keys={false} value={tab} onChange={(id) => put({ tab: id as BriefTab })} tabs={tabs} />}
        right={
          <>
            <span className={styles.date}>
              <IconBtn icon="chevl" label={t('page.prevDay')} size="sm" disabled={date <= shift(today, -back)} disabledReason={t('page.backLimit', { count: back })} onClick={() => put({ date: shift(date, -1) })} />
              <span className="num" data-date={date}>
                {mm}.{dd}
                <span data-fold="1"> {new Date(day0).toLocaleDateString(intlLocale(), { weekday: 'short' })}</span>
                {isToday && <i>{t('page.today')}</i>}
              </span>
              <IconBtn icon="chev" label={t('page.nextDay')} size="sm" disabled={isToday} disabledReason={t('page.latestDay')} onClick={() => put({ date: shift(date, 1) })} />
            </span>
            {/* The top bar says 已连接. */}
            {(loading || (stale && !offline)) && <span className={styles.conn}><StatusLamp size="sm" state={loading ? 'idle' : 'broken'} label={loading ? t('common:status.loading') : t('page.refreshFailed')} /></span>}
            <Menu label={t('dnd.label')} align="right" items={dnd} />
            <QuietDialog open={quietCustom} onClose={() => setQuietCustom(false)} onStart={(m) => a.onPause('quiet', m)} />
          </>
        }
        bottom={<ActionBand />}
      />
      <div className={styles.ov}>
        <PageIssues offline={offline} at={snap.now}>
          {offline ? (
            <PowerState
              state="unlinked"
              mode="block"
              title={t('page.offlineTitle')}
              reason={t('page.offlineReason', { lost: lostText, time: formatClock(snap.now) })}
              action={{ label: t('common:actions.restartBackgroundService'), onClick: restart }}
              more={
                <Btn variant="ghost" size="sm" icon="refresh" onClick={reread}>
                  {t('page.reread')}
                </Btn>
              }
            >
              {content}
            </PowerState>
          ) : (
            content
          )}
        </PageIssues>
      </div>
      {ep && <EpisodeSheet ep={ep} onClose={() => setEp(null)} />}
      {sumRow && <SummarySheet row={sumRow} onClose={() => setSum(null)} />}
      {errs && <ErrorSheet errors={dayQ.data?.errors} isToday={isToday} go={go} onClose={() => setErrs(false)} />}
    </div>
  );
}
