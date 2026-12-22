import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import { AgentdCallError } from '../../bridge/agentd';
import { readReasonText } from '../../domain/errorText';
import { keyText } from '../../bridge/platformText';
import { DIAG_STATE_KEY, useDiagState } from '../../data/diag';
import { FACTS_KEY, useMemory } from '../../data/memory';
import { dayKey, type MemorySource, type WireDiagState } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { DAY } from '../../domain/units';
import { stateVisual } from '../../domain/status';
import { useDemo } from '../../shell/demo';
import { BottomBarSlot, PageHeaderSlot } from '../../shell/headerSlot';
import { useGo } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { Btn, ErrBar, Kbd, type KbdItem, pageKeysOff, Skel, SkelShapes } from '../../ui';
import { GameFrame, LoadBar, StatusLamp } from '../../ui/game';
import { StateGlyph } from '../../ui/game/StateGlyph';
import { added14, isCandidate, SRC_ORDER, sum } from '../memory/model';
import { usePageParams } from '../../shell/feedback';
import { KEY, nowOf, pageNow, readTask, taskGuessOf } from '../observe/data';
import { useDiagStream } from '../diag/useDiag';
import { useNow } from '../overview/nav';
import { useActions } from '../observe/useActions';
import { INTERP_POLL_MS, RUN_KEY, RUNS_KEY, useInterp, useRuns } from './data';
import { DetailHead } from './Detail';
import { InterpView } from './InterpView';
import { obsResult, reasonText, runError, runState } from './labels';
import { Line, type CardRead } from './Line';
import { MemView } from './MemView';
import { interpState, isStation, lineWord, memState, obsState, phaseOf, STATIONS, storeState, troubled, type StationId, type StationState, type States } from './model';
import { ObsView } from './ObsView';
import { RunSheet } from './RunSheet';
import { StoreView } from './StoreView';
import styles from './Pipeline.module.css';

const noItem = () => {};
const NO_DIAG: Partial<WireDiagState> = {};
const offlineOf = (e: unknown) => e instanceof AgentdCallError && e.code === 'offline';
/** The plug-in each station runs under; 观察 reads /diag/state, which no plug-in switches off. */
const STATION_PLUGIN: Readonly<Record<StationId, PluginId | null>> = { obs: null, interp: 'screen_awareness', mem: 'light_ai', store: 'light_ai' };

/** The big number while a read is on its way. */
function Skeleton() {
  const { t } = useTranslation('common');
  return <span className={styles.skel} role="img" aria-label={t('status.loading')}><SkelShapes shape="block" /></span>;
}

/** 最近 6 次观察的结果：实心成功、红失败、空心被挡。 */
function ObsDots({ recent }: { recent: ReadonlyArray<{ request_id: string; state: string }> }) {
  const { t } = useTranslation('pipeline');
  return (
    <span className={styles.dots} aria-label={t('page.obsDots', { count: recent.length, list: recent.map((r) => obsResult(r.state)?.label ?? t('page.other')).join(t('page.listSep')) })}>
      {recent.map((r) => (
        <i key={r.request_id} data-r={r.state === 'ready' ? 'ok' : r.state === 'failed' ? 'fail' : 'skip'} />
      ))}
    </span>
  );
}

/** 记忆页的管线页签（开发者）：观察 → 理解 → 整理 → 记忆库四个工位排成一条线，选中一个看它的详情；Q / E 留给记忆页的页签。 */
export function PipelineView() {
  const { t } = useTranslation(['pipeline', 'common', 'plugins']);
  const { state, still } = useDemo();
  const params = usePageParams();
  const go = useGo();
  const qc = useQueryClient();
  const base = useMemo(() => pageNow(), []);
  const now = useNow(base, still);
  const reads = state !== 'loading' && state !== 'error';
  const empty = state === 'empty';
  const day = dayKey(now);

  // agentd refuses a read whose plug-in is off (409 plugin_off); that station says so instead of reading.
  const plugins = usePlugins();
  const on = Object.fromEntries(STATIONS.map((k) => [k, STATION_PLUGIN[k] == null || plugins[STATION_PLUGIN[k]]])) as Readonly<Record<StationId, boolean>>;
  const pluginOf = (k: StationId) => {
    const p = STATION_PLUGIN[k];
    return p ? t(`plugins:${p}`) : '';
  };
  // Interpretation runs only under 屏幕感知, but agentd lists them only under 每日简报 (/summary/runs).
  const interpListed = plugins.daily_brief;
  const diag = useDiagState({ enabled: reads });
  useDiagStream(reads, noItem);
  const task = useQuery({ queryKey: KEY.task, queryFn: readTask, enabled: reads && !empty && plugins.screen_awareness, refetchInterval: INTERP_POLL_MS });
  const mem = useMemory({ enabled: reads && on.store });
  const interp = useInterp(reads && !empty && on.interp && interpListed, day);
  const runs = useRuns(reads && !empty && on.mem, day, plugins.daily_brief);
  const act = useActions();

  const offline = state === 'error' || [diag, mem, interp, runs, runs.today, task].some((q) => offlineOf(q.error));
  const cached = [diag, mem, interp, runs, runs.today, task].some((q) => q.data !== undefined);
  const diagData: Partial<WireDiagState> | undefined = empty ? NO_DIAG : diag.data;
  const interpData = empty ? [] : interp.data;
  const runData = empty ? [] : runs.data;
  // When today's batches cannot be read, the counts take the ones the newest rows hold.
  const todayData = empty ? [] : (runs.today.data ?? (runs.today.isError ? runData?.filter((r) => r.purpose === 'extract' && dayKey(r.at) === day) : undefined));
  const facts = useMemo(() => (empty ? [] : mem.data?.facts), [empty, mem.data]);

  // Each station: its data derives the state; a read still on its way says 读取中, a failed one 读不到.
  const readOf = <T,>(data: T | undefined, failed: boolean, derive: (d: T) => StationState): StationState =>
    data !== undefined ? derive(data) : state !== 'loading' && (offline || failed) ? { phase: 'unread', why: null } : { phase: 'loading', why: null };
  const today = todayData ?? [];
  // Before today's first batch, the newest rows may still hold an earlier one.
  const extract = today.length > 0 ? today : (runData ?? []).filter((r) => r.purpose === 'extract');
  const candidates = facts?.filter(isCandidate).length ?? 0;
  const off = (k: StationId): StationState => ({ phase: 'pause', why: t('model.why.pluginOff', { plugin: pluginOf(k) }) });
  const states: States = {
    obs: readOf(diagData, diag.isError, (d) => obsState(d.observation, d.budget?.screenshots ?? null)),
    interp: !on.interp ? off('interp') : interpListed ? readOf(interpData, interp.isError, interpState) : { phase: 'unread', why: t('model.why.interpUnlisted', { plugin: t('plugins:daily_brief') }) },
    mem: on.mem ? readOf(runData && (empty ? [] : runs.today.data), runs.isError || runs.today.isError, () => memState(mem.data ? !mem.data.recording : false, !empty && runs.capped, extract)) : off('mem'),
    store: on.store ? readOf(facts, mem.isError, () => storeState(candidates)) : off('store'),
  };

  const [picked, setPicked] = useState<StationId | null>(null);
  const [sheet, setSheet] = useState<string | null>(null);
  const [row, setRow] = useState<string | null>(null);
  useEffect(() => {
    const s = params.get('station');
    const run = params.get('run');
    setPicked(isStation(s) ? s : run ? 'mem' : null);
    setSheet(run);
    setRow(run);
  }, [params]);
  const trouble = offline ? null : troubled(states);
  const sel: StationId = picked ?? trouble ?? 'mem';
  const pick = (k: StationId) => {
    setPicked(k);
    setRow(null);
  };

  // Cards: today's throughput of each station.
  const shots = diagData?.budget?.screenshots ?? null;
  const recent = diagData?.observation?.recent ?? [];
  const nowData = diagData ? nowOf(diagData) : null;
  const active = facts?.filter((f) => !isCandidate(f)) ?? [];
  const added = added14(facts ?? [], now);
  const todayDone = today.filter((r) => r.state !== 'running');
  const big = (v: number | undefined, k: StationId) => (v !== undefined ? v || '—' : states[k].phase === 'loading' ? <Skeleton /> : '—');
  const num = <b className="num" />;
  const cards: Record<StationId, CardRead> = {
    obs: {
      value: diagData ? (shots ? shots.used : '—') : big(undefined, 'obs'),
      ...(shots ? { unit: `/${shots.limit}`, note: <LoadBar variant="port" fraction={shots.limit > 0 ? shots.used / shots.limit : 0} label={t('page.card.shotQuota')} /> } : {}),
      sub:
        recent.length > 0 ? (
          <>
            <span>{t('page.card.shotsRecent', { count: recent.slice(0, 6).length })}</span>
            <ObsDots recent={recent.slice(0, 6)} />
          </>
        ) : diagData ? (
          t('page.card.noRequests')
        ) : null,
    },
    interp: {
      value: big(interpData?.length, 'interp'),
      note: t('page.card.interpToday'),
      sub: nowData?.activity ? (
        <Trans t={t} i18nKey="page.card.activity" values={{ activity: nowData.activity.label }} components={{ v: <b className={styles.subValue} /> }} />
      ) : diagData ? (
        t('page.card.noGuess')
      ) : null,
    },
    mem: {
      value: big(todayData && todayDone.length, 'mem'),
      note: t('page.card.memToday'),
      sub:
        runData && runData.length > 0 ? (
          <>
            <span>
              {today.some((r) => runs.unread.has(r.id)) ? (
                t('page.card.writtenUnread')
              ) : (
                <Trans t={t} i18nKey="page.card.written" count={sum(today.map((r) => runs.digest.get(r.id)?.changes.length ?? 0))} components={{ num }} />
              )}
            </span>
            <span>
              <Trans t={t} i18nKey="page.card.noNew" values={{ n: today.filter((r) => r.state === 'no_new_knowledge').length }} components={{ num }} />
            </span>
          </>
        ) : runData ? (
          t('mem.none')
        ) : null,
    },
    store: {
      value: big(facts && active.length, 'store'),
      note: t('page.card.stored'),
      sub:
        facts && facts.length > 0 ? (
          <>
            <span>
              <Trans t={t} i18nKey="page.card.addedToday" values={{ n: added.at(-1) ?? 0 }} components={{ num }} />
            </span>
            <span>
              <Trans t={t} i18nKey="page.card.added14" values={{ n: sum(added) }} components={{ num }} />
            </span>
          </>
        ) : facts ? (
          t('page.card.noMemory')
        ) : null,
    },
  };

  const lastExtract = extract[0];
  const lastCode = lastExtract ? runs.digest.get(lastExtract.id)?.code : null;
  const alert: { at: StationId; text: ReactNode; onClick: () => void } | null =
    trouble === 'mem' && lastExtract
      ? {
          at: 'mem',
          text: (
            <>
              <span className="num">{formatClock(lastExtract.at)}</span> {t('page.alert.mem', { state: lastCode ? reasonText(lastCode) : (runState(lastExtract.state) ?? '') })}
            </>
          ),
          onClick: () => {
            pick('mem');
            setRow(lastExtract.id);
            setSheet(lastExtract.id);
          },
        }
      : trouble === 'interp' && interpData?.[0]
        ? {
            at: 'interp',
            text: (
              <>
                <span className="num">{formatClock(interpData[0].at)}</span> {t('page.alert.interp', { why: runError(interpData[0].error) ?? runState(interpData[0].outcome) ?? t('page.alert.noReason') })}
              </>
            ),
            onClick: () => pick('interp'),
          }
        : trouble === 'obs'
          ? { at: 'obs', text: t('page.alert.obs'), onClick: () => pick('obs') }
          : null;

  // Row ids of the open station, in table order, for ↑ / ↓.
  const rowIds: string[] =
    sel === 'obs'
      ? [...(diagData?.observation?.pending ?? []).map((p) => `wait-${p.request_id}`), ...recent.map((r) => r.request_id)]
      : sel === 'interp'
        ? (interpData ?? []).map((r) => r.id)
        : sel === 'mem'
          ? (runData ?? []).map((r) => r.id)
          : SRC_ORDER;
  const detailRef = useRef<HTMLDivElement>(null);
  const latest = useRef({ sel, row, rowIds, runData });
  latest.current = { sel, row, rowIds, runData };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || pageKeysOff(e)) return;
      const l = latest.current;
      const k = e.key;
      const step = k === 'ArrowLeft' ? -1 : k === 'ArrowRight' ? 1 : 0;
      if (step) {
        e.preventDefault();
        pick(STATIONS[(STATIONS.indexOf(l.sel) + step + STATIONS.length) % STATIONS.length] ?? 'mem');
        return;
      }
      if ((k === 'ArrowDown' || k === 'ArrowUp') && l.rowIds.length > 0) {
        e.preventDefault();
        const i = l.row == null ? -1 : l.rowIds.indexOf(l.row);
        const next = l.rowIds[Math.max(0, Math.min(l.rowIds.length - 1, i < 0 ? 0 : i + (k === 'ArrowDown' ? 1 : -1)))] ?? null;
        setRow(next);
        return;
      }
      if (k === 'Enter' && l.row != null && !(e.target instanceof HTMLElement && e.target.closest('button, a, [role="button"]'))) {
        const toggle = detailRef.current?.querySelector<HTMLElement>('[data-stub="ExpandRow"][data-selected] [role="button"]');
        e.preventDefault();
        if (toggle) toggle.click();
        else if (l.sel === 'mem' && l.runData?.some((r) => r.id === l.row && r.state !== 'running')) setSheet(l.row);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    detailRef.current?.querySelector('[data-stub="ExpandRow"][data-selected]')?.scrollIntoView?.({ block: 'nearest' });
  }, [row]);

  const retry = () => {
    void qc.invalidateQueries({ queryKey: DIAG_STATE_KEY });
    void qc.invalidateQueries({ queryKey: FACTS_KEY });
    void qc.invalidateQueries({ queryKey: RUNS_KEY });
    void qc.invalidateQueries({ queryKey: RUN_KEY });
    void qc.invalidateQueries({ queryKey: ['pipeline', 'interp'] });
    void qc.invalidateQueries({ queryKey: KEY.task });
  };

  const word = offline ? null : lineWord(states);
  const bySource = Object.fromEntries(SRC_ORDER.map((s) => [s, active.filter((f) => f.source === s).length])) as Record<MemorySource, number>;
  const detail = (): ReactNode => {
    const st = states[sel];
    if (st.phase === 'loading') return <Skel rows={5} />;
    if (!on[sel]) return <ErrBar tone="warning" message={t('page.pluginOff', { plugin: pluginOf(sel) })} />;
    if (sel === 'interp' && !interpListed) return <ErrBar tone="warning" message={t('page.interpUnlisted', { plugin: t('plugins:daily_brief') })} />;
    if (sel === 'obs') return diagData ? <ObsView diag={diagData} readAt={diag.dataUpdatedAt || now} selected={row} onSelect={setRow} /> : <ErrBar message={t('page.unread.obs')} detail={readReasonText(diag.error)} onRetry={retry} />;
    if (sel === 'interp')
      return interpData ? (
        <InterpView
          runs={interpData}
          now={nowData}
          guess={empty ? null : taskGuessOf(task.data)}
          taskUnread={!empty && task.isError}
          selected={row}
          onSelect={setRow}
          onEpisode={(ep) => go({ page: 'overview', ep: String(ep) })}
          onCorrect={act.correct}
          onReject={act.rejectGuess}
          onClear={act.clearItems}
        />
      ) : (
        <ErrBar message={t('page.unread.interp')} detail={readReasonText(interp.error)} onRetry={retry} />
      );
    if (sel === 'mem')
      return runData ? (
        <MemView runs={runData} digest={runs.digest} unread={runs.unread} onRetry={retry} today={today} picked={params.get('run')} selected={row} onSelect={setRow} onRecord={setSheet} onChat={() => go({ page: 'chat' })} />
      ) : (
        <ErrBar message={t('page.unread.mem')} detail={readReasonText(runs.error ?? runs.today.error)} onRetry={retry} />
      );
    return facts ? (
      <StoreView bySource={bySource} added={added} since={now - 13 * DAY} selected={row} onSelect={setRow} onSource={(src) => go({ page: 'memory', view: 'about', src })} />
    ) : (
      <ErrBar message={t('page.unread.store')} detail={readReasonText(mem.error)} onRetry={retry} />
    );
  };

  const action =
    sel === 'obs' ? (
      <Btn variant="secondary" onClick={() => go({ page: 'settings', group: 'privacy' })}>
        {t('page.obsSettings')}
      </Btn>
    ) : sel === 'store' && candidates > 0 ? (
      <Btn variant="primary" onClick={() => go({ page: 'memory', view: 'about' })}>
        {t('page.review', { count: candidates })}
      </Btn>
    ) : sel === 'mem' || sel === 'store' ? (
      <Btn variant="secondary" onClick={() => go({ page: 'memory', view: 'about' })}>
        {t('page.viewProfile')}
      </Btn>
    ) : null;
  const keys: KbdItem[] = [
    { keys: ['←', '→'], label: t('page.keys.station') },
    { keys: ['↑', '↓'], label: t('page.keys.row') },
    { keys: ['↵'], label: t('page.keys.open'), more: true },
    { keys: ['Q', 'E'], label: t('page.keys.tabs'), more: true },
    { keys: ['esc'], label: t('page.keys.home') },
  ];

  return (
    <div className={styles.page} data-view="pipeline" data-state={state ?? 'ok'}>
      <PageHeaderSlot
        right={
          <span className={styles.reads}>
            <span data-fold="1">{t('page.since')}</span>
            {word && (
              <>
                <i className={styles.sl} data-fold="1" aria-hidden="true" />
                <span className={styles.word} data-phase={word.phase} role="status">
                  <StateGlyph shape={word.phase === 'ok' ? 'check' : stateVisual(phaseOf(word.phase).key).shape} />
                  {word.text}
                </span>
              </>
            )}
            <StatusLamp state={offline ? 'broken' : 'ok'} label={offline ? t('common:status.disconnected') : t('page.live')} />
          </span>
        }
      />
      <BottomBarSlot
        lead={
          <span aria-hidden="true">
            <Kbd variant="bar" held items={keys.map((it) => ({ ...it, keys: it.keys.map((k) => keyText(k)) }))} />
          </span>
        }
        actions={action}
      />
      {offline && <ErrBar message={t(cached ? 'page.offline' : 'page.offlineUnread')}staleAt={diag.dataUpdatedAt || undefined} onRetry={retry} />}
      <Line states={states} cards={cards} selected={sel} onSelect={pick} flow={{ obs: (diagData?.observation?.pending?.length ?? 0) > 0, mem: lastExtract?.state === 'running' }} stale={offline} alert={alert} />
      <div className={styles.detail}>
        <GameFrame label={t('page.stationDetail')}>
          <div className={styles.dt}>
            <DetailHead k={sel} state={states[sel]} />
            <div key={sel} ref={detailRef} className={styles.scroll} data-station={sel}>
              {detail()}
            </div>
          </div>
        </GameFrame>
      </div>
      <RunSheet id={sheet} onClose={() => setSheet(null)} />
    </div>
  );
}
