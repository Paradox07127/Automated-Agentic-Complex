// 每日简报：像屏幕使用时间那样的统计页。顶栏右端「日 · 7 天 · 30 天」和日期翻页，写在地址的 range= 和 date= 里；
// 日读 GET /brief/day（和前 7 天的 /brief/range 作同小时均值），7 天、30 天读 GET /brief/range；这一天发生的事取各自原有的接口。
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { getBridge } from '../../bridge';
import { get } from '../../bridge/agentd';
import type { MemorySessionsResponse } from '../../bridge/agentd-routes.generated';
import { dayKey, effectiveState, sortPending } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { intlLocale } from '../../i18n';
import { IconBtn, Btn, PageIssues, Region } from '../../ui';
import { GameSeg, Ground, PowerState, StatusLamp } from '../../ui/game';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { usePlugins } from '../../shell/plugins';
import { chatRuns } from '../../shell/switches';
import { useToast } from '../../shell/toast';
import { shellFailure } from '../character/labels';
import { readBriefDay, readBriefRange } from './briefDay';
import { EpisodeSheet, SummarySheet } from './DayTimeline';
import { DayView } from './DayView';
import { ErrorSheet } from './ErrorSheet';
import { dayEvents } from './events';
import { useKernelRead } from './kernel';
import { clock } from './load';
import { readConvs } from './loadBrief';
import { useGo, useNow } from './nav';
import type { SideTab } from './Parts';
import { isExpired } from './pending';
import { RangeView } from './RangeView';
import { dayStart, hourAvg, MAX_BACK, md, rangeOf, shift, VIEWS, type View } from './stats';
import { parseTodayParams } from './today';
import { useOverview, type OverviewScope } from './useOverview';
import s from './Stats.module.css';

/** The snapshot for 待处理 and tasks, and today's conversations; nothing of 在做. */
const SCOPE: OverviewScope = { snapshot: true, running: false, brief: true };

/** Noon of `day`: the reads that take a clock pick their day from it. */
function noonOf(day: string): number {
  return new Date(dayStart(day)).setHours(12);
}

/** How long a restart may take before the page says agentd did not come back. */
const RESTART_WAIT_MS = 30_000;

/** Links name the side tab by its old brief name: `char` opens her column, `tm` the apps. */
const SIDE_OF: Record<string, SideTab> = { char: 'her', tm: 'apps' };

export function OverviewPage() {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { state, demo, still } = useDemo();
  const dev = useDevMode();
  const go = useGo();
  const toast = useToast();
  const plugins = usePlugins();
  const ov = useOverview(demo, state, SCOPE);
  const { q, data: snap, brief } = ov;
  const loading = !q.data && !q.isError;
  const offline = !!q.data && snap.connection !== 'connected';
  const lostOf = (connection: string | undefined) => t(connection === 'unauthorized' ? 'page.lostUnauthorized' : 'page.lostNoResponse');
  const lostText = lostOf(snap.connection);
  // A jump elsewhere keeps this page on screen under the new URL until the next page loads; only its own path's query counts.
  const [path] = useState(useRouterState({ select: (x) => x.location.pathname }));
  const search = useRouterState({ select: (x) => (x.location.pathname === path ? x.location.searchStr : '') });
  const params = useMemo(() => parseTodayParams(search), [search]);
  const [ep, setEp] = useState<string | null>(null);
  useEffect(() => setEp(params.ep), [params]);

  const retention = useKernelRead(demo === 'kernel-off' ? 'logged-out' : null, (r) => r.history_retention).data;
  const back = retention === '7d' ? 6 : retention === '30d' ? 29 : MAX_BACK;
  const url = new URLSearchParams(search);
  // The router writes a number-like string value in quotes.
  const view: View = VIEWS.find((v) => v === url.get('range')?.replaceAll('"', '')) ?? 'd';
  const today = dayKey(clock());
  const asked = url.get('date');
  // A linked session summary keeps its day: agentd keeps those past the retention, and answers /brief/day back to 90 days.
  const reach = params.sum ? MAX_BACK : back;
  const date = asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked >= shift(today, -reach) && asked <= today ? asked : today;
  const isToday = date === today;
  const navigate = useNavigate();
  const put = (next: { range?: View; date?: string; sum?: undefined; ep?: undefined }) =>
    void navigate({ to: path, search: (prev: Record<string, unknown>) => ({ ...prev, ...next }), replace: true });
  const reads = state !== 'loading';

  // Today goes on while the page is open: hour bars, reminders and new memories send no feed event.
  const dayQ = useQuery({ queryKey: ['brief', 'day', date], queryFn: () => readBriefDay(date), enabled: reads && view === 'd', refetchInterval: () => (isToday && !document.hidden ? 60_000 : false) });
  // The 7 days before, for each hour's mean; only while there are hour bars to draw it over.
  const before = { from: shift(date, -7) < shift(today, -MAX_BACK) ? shift(today, -MAX_BACK) : shift(date, -7), to: shift(date, -1) };
  const avgOn = reads && view === 'd' && !!dayQ.data?.focus.enabled && before.from <= before.to;
  const avgQ = useQuery({
    queryKey: ['brief', 'range', before.from, before.to],
    queryFn: () => readBriefRange(before.from, before.to),
    enabled: avgOn,
  });
  const span = view === 'd' ? null : rangeOf(view, date, today);
  const rangeQ = useQuery({ queryKey: ['brief', 'range', span?.from, span?.to], queryFn: () => readBriefRange(span!.from, span!.to), enabled: reads && span != null });

  const [side, setSide] = useState<SideTab>(SIDE_OF[url.get('tab') ?? ''] ?? 'her');
  const work = plugins.personal_agent || plugins.coding_sessions;
  const chat = chatRuns(plugins);
  const convQ = useQuery({ queryKey: ['overview', demo, 'convs', date], queryFn: () => readConvs(noonOf(date)), enabled: reads && view === 'd' && !isToday && chat });
  // A disabled query still holds what it read while 对话 was on.
  const convRead = chat ? (isToday ? brief?.convs : convQ.data) : [];
  const convs = convRead ?? [];
  // null: the list could not be read; `last` undefined: that conversation's turns could not.
  const talkLost = convRead === null || convs.some((c) => c.last === undefined);
  const waiting = isToday && (work || plugins.external_access) ? snap.pending.filter((p) => !p.resolved) : [];
  // Approval windows run out by the second; the list drops one as soon as it has.
  const now = useNow(snap.now, still, waiting.some((p) => p.kind === 'approval' && p.seconds_left != null) ? 1000 : 60_000);
  const day0 = dayStart(date);
  const day1 = dayStart(shift(date, 1));
  const inDay = (at: number) => at >= day0 && at < day1;
  const pending = sortPending(waiting.filter((p) => !isExpired(p, now, snap.now)));
  const done = q.data && work ? snap.tasks.filter((x) => x.source !== 'ext' && inDay(x.updated_at) && effectiveState(x, snap) === 'done') : [];

  const fake = !window.agenticComplex && demo ? `&demo=${encodeURIComponent(demo)}` : '';
  const sumQ = useQuery({
    queryKey: ['today', demo, 'l1', date],
    queryFn: async () => (await get<MemorySessionsResponse>(`/memory/sessions?day=${date}${fake}`)).sessions,
    enabled: reads && !!params.sum,
  });
  const [sum, setSum] = useState<string | null>(null);
  useEffect(() => setSum(params.sum), [params.sum]);
  const sumRow = sumQ.data?.find((r) => r.id === sum) ?? null;
  const [errs, setErrs] = useState(false);
  const [rereading, setRereading] = useState(false);
  const [restarting, setRestarting] = useState(false);

  const views = VIEWS.map((v) => ({ value: v, label: t(`stats.range.${v}`) }));
  const content =
    view === 'd' ? (
      <Region q={dayQ} what={t('common:nav.dailyReport')} reserve={{ height: 480 }} skel="cards">
        {(d) => (
          <DayView
            day={d}
            isToday={isToday}
            avg={avgQ.data ? hourAvg(avgQ.data.days) : null}
            events={dayEvents({ day: d, done, pending, convs, dev })}
            side={side}
            onSide={setSide}
            go={go}
            onErrors={() => setErrs(true)}
            onCost={dev ? () => go({ page: 'diag', tab: 'flow', item: 'usage' }) : undefined}
            unavailable={q.isError && !q.data}
            talkUnavailable={talkLost}
            onReread={reread}
            rereading={rereading}
          />
        )}
      </Region>
    ) : (
      <Region q={rangeQ} what={t('common:nav.dailyReport')} reserve={{ height: 480 }} skel="cards">
        {(r) => <RangeView range={r} view={view} today={today} min={shift(today, -back)} minReason={t('page.backLimit', { count: back })} side={side} onSide={setSide} go={go} onDay={(d) => put({ range: 'd', date: d })} />}
      </Region>
    );
  const reread = () => {
    if (rereading) return;
    setRereading(true);
    void (async () => {
      const result = await q.refetch();
      if (!result.isSuccess || result.data.connection !== 'connected') {
        toast(t('page.stillOffline', { lost: lostOf(result.data?.connection) }), { severity: 'warning' });
        return;
      }
      const parts: Promise<boolean>[] = [(view === 'd' ? dayQ.refetch() : rangeQ.refetch()).then((r) => r.isSuccess)];
      if (avgOn) parts.push(avgQ.refetch().then((r) => r.isSuccess));
      if (view === 'd' && chat) parts.push(isToday ? ov.reads.brief.refetch().then((r) => r.isSuccess && r.data.convs !== null) : convQ.refetch().then((r) => r.isSuccess && r.data !== null));
      // A read that failed says so in its own section.
      if ((await Promise.all(parts)).every(Boolean)) toast(t('page.refreshed'));
    })().finally(() => setRereading(false));
  };
  const restart = () => {
    if (restarting) return;
    setRestarting(true);
    getBridge().supervisor.restart('agentd').then(
      () => toast(t('page.restarting')),
      (e: unknown) => {
        setRestarting(false);
        toast(t('page.restartFailed', { reason: shellFailure(e) }), { severity: 'danger' });
      },
    );
  };
  // The page comes back on its own reads; the restart is done when they find agentd connected.
  useEffect(() => {
    if (!restarting) return;
    if (!offline) {
      setRestarting(false);
      toast(t('page.restarted'));
      return;
    }
    const id = setTimeout(() => {
      setRestarting(false);
      toast(t('page.restartTimeout'), { severity: 'danger' });
    }, RESTART_WAIT_MS);
    return () => clearTimeout(id);
  }, [restarting, offline, toast, t]);

  return (
    <div className={s.page} data-page="overview">
      <span className={s.paper}>
        <Ground tone="paper" />
      </span>
      <EdgeDeco />
      <PageHeaderSlot
        right={
          <span className={s.head}>
            <GameSeg label={t('stats.range.label')} value={view} onChange={(v) => put({ range: v as View })} options={views} />
            <span className={s.date}>
              <IconBtn icon="chevl" label={t('page.prevDay')} shape="square" disabled={date <= shift(today, -back)} disabledReason={t('page.backLimit', { count: back })} onClick={() => put({ date: shift(date, -1) })} />
              <b data-date={date}>{md(date)}</b>
              <span data-fold="1">{new Date(day0).toLocaleDateString(intlLocale(), { weekday: 'short' })}</span>
              <IconBtn icon="chev" label={t('page.nextDay')} shape="square" disabled={isToday} disabledReason={t('page.latestDay')} onClick={() => put({ date: shift(date, 1) })} />
            </span>
            {/* The top bar says 已连接. */}
            {(loading || (q.isError && !offline)) && <StatusLamp size="sm" state={loading ? 'idle' : 'broken'} label={loading ? t('common:status.loading') : t('page.refreshFailed')} />}
          </span>
        }
      />
      <PageIssues offline={offline} at={snap.now}>
        {offline ? (
          <PowerState
            state="unlinked"
            mode="block"
            title={t('page.offlineTitle')}
            reason={t('page.offlineReason', { lost: lostText, time: formatClock(snap.now) })}
            action={{ label: t('common:actions.restartBackgroundService'), onClick: restart }}
            more={
              <Btn variant="ghost" size="sm" icon="refresh" loading={rereading} onClick={reread}>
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
      {ep && (
        <EpisodeSheet
          ep={ep}
          onClose={() => {
            setEp(null);
            put({ ep: undefined });
          }}
        />
      )}
      {sum && (sumRow || sumQ.isError || sumQ.isSuccess) && (
        <SummarySheet
          row={sumRow}
          error={sumQ.isError ? t('timeline.summaryGone') : null}
          onRetry={() => void sumQ.refetch()}
          onClose={() => {
            setSum(null);
            put({ sum: undefined });
          }}
        />
      )}
      {errs && <ErrorSheet errors={dayQ.data?.errors} isToday={isToday} go={go} onClose={() => setErrs(false)} />}
    </div>
  );
}
