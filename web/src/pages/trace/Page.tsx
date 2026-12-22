import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { appNow } from '../../bridge/clock';
import { keyText, revealText } from '../../bridge/platformText';
import { type TraceEvent, traceEvents } from '../../bridge/traceEvents';
import type { ChartStatus } from '../../charts';
import { isoToMs, isoWithOffset } from '../../domain';
import type { VisualStateKey } from '../../domain/states';
import type { WireTraceTurn } from '../../domain/wire';
import { intlLocale } from '../../i18n';
import { useDemo } from '../../shell/demo';
import { BottomBarSlot, PageHeaderSlot } from '../../shell/headerSlot';
import { navigate as jump } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { useToast } from '../../shell/toast';
import { Btn, isTyping, Kbd, type KbdItem, overlayOpen, pageKeysOff, Sheet } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { shellFailure } from '../character/labels';
import { demoSource, learnedOf, useTraceRows, useTurnFacts } from '../chat/useTurnData';
import { useDiagStream } from '../diag/useDiag';
import type { WireDiagItem } from '../diag/wire';
import { useParam } from '../overview/nav';
import { useMaxWidth } from '../pipeline/narrow';
import { type ResFilter, shapeOf, type SrcGroup, useConvTitles, useTraceRow, useTurnEvents, useTurnItems } from './data';
import { LaneView } from './LaneView';
import { RANGES } from './lanes';
import { dayRange, DEFAULT_LEVELS, filledSources, type LogFilters, LogView, shownLines } from './LogView';
import { buildTurn } from './steps';
import { TurnDetail } from './TurnDetail';
import { isOffline, TurnList, visibleTurns } from './TurnList';
import { logReport } from './logReport';
import { logIds, useLogs } from './useLogs';
import type { LogSourceId } from '../../../../protocol/ui-bridge/shell.mts';
import bs from './Bars.module.css';
import t from './Trace.module.css';

const newestFirst = (a: WireTraceTurn, b: WireTraceTurn) => isoToMs(b.started_at) - isoToMs(a.started_at);
/** The widest range the lanes offer, so every range choice is drawn from one read. */
const LANE_SPAN_MS = Math.max(...RANGES) * 60_000;

/** Every event of the lanes' stretch ending at `now`, page after page. */
async function laneStretch(now: number): Promise<TraceEvent[]> {
  const [since, until] = [isoWithOffset(now - LANE_SPAN_MS), isoWithOffset(now)];
  const out: TraceEvent[] = [];
  let cursor: string | null = null;
  do {
    const page = await traceEvents({ since, until, cursor });
    out.push(...page.events);
    cursor = page.cursor;
  } while (cursor != null);
  return out;
}

const UPDATES_LIST = new Set(['input.received', 'model.finished', 'playback.ended', 'playback.interrupted', 'turn.settled']);
const isLogId = (v: string | null): v is LogSourceId => v != null && (logIds() as string[]).includes(v);

export interface TraceViewProps {
  tab: 'turns' | 'lanes' | 'logs';
  /** 诊断's tabs, put in the command bar. */
  tabs: ReactNode;
}

/** 诊断's 对话轮次, 事件线 and 日志 tabs. */
export function TraceView({ tab, tabs }: TraceViewProps) {
  const { t: tr } = useTranslation(['trace', 'common']);
  const { state, demo, still } = useDemo();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const plugins = usePlugins();
  const off = state === 'loading' || state === 'empty';
  const live = !off && state !== 'error';
  const src = demoSource(demo);
  const rows = useTraceRows(live, src);
  const all = useMemo(() => (state === 'empty' ? [] : [...(rows.data?.values() ?? [])].sort(newestFirst)), [rows.data, state]);
  const noOf = useMemo(() => new Map(all.map((r, i) => [r.turn_id, all.length - i])), [all]);
  const turnParam = useParam('turn');
  const atParam = Number(useParam('at') ?? NaN);
  const srcParam = useParam('src');
  const put = useCallback((patch: Record<string, string | undefined>) => void navigate({ to: '/diag', search: (prev: Record<string, unknown>) => ({ ...prev, ...patch }), replace: true }), [navigate]);

  // Below 1200 px a turn's detail opens in a drawer over the list instead of beside it.
  const narrow = useMaxWidth(1199);
  // A link to one turn opens it; under 1200 px that is the drawer.
  const [drawer, setDrawer] = useState(() => turnParam != null);
  const showsTurnDetail = tab === 'turns' && (!narrow || drawer);
  const facts = useTurnFacts(live && showsTurnDetail, src);
  const convs = useConvTitles(live && showsTurnDetail && src == null);
  const [q, setQ] = useState('');
  const [group, setGroup] = useState<SrcGroup>('all');
  const [res, setRes] = useState<ResFilter>('all');
  const turnSearch = useRef<HTMLInputElement>(null);
  const logSearch = useRef<HTMLInputElement>(null);

  // Opening on the newest turn that has ended; a running one stays on top without taking the pick.
  // `turn` is a turn_id or a trace_id (notifications link the trace_id); one the list does not hold is asked for by both.
  const atTurn = Number.isFinite(atParam) ? all.findLast((r) => isoToMs(r.started_at) >= atParam) : undefined;
  const listed = turnParam ? all.find((r) => r.turn_id === turnParam || r.trace_id === turnParam) : undefined;
  const selId = listed?.turn_id ?? turnParam ?? atTurn?.turn_id ?? (all.find((r) => shapeOf(r) !== 'run') ?? all[0])?.turn_id ?? null;
  const recent = selId ? (rows.data?.get(selId) ?? null) : null;
  const ask = showsTurnDetail && live && src == null && rows.isSuccess && !recent;
  const byTurn = useTraceRow(selId, 'turn_id', ask);
  const byTrace = useTraceRow(selId, 'trace_id', ask && byTurn.isSuccess && byTurn.data == null);
  const exact = byTurn.isSuccess && byTurn.data == null ? byTrace : byTurn;
  const selRow = recent ?? exact.data ?? null;
  const selTurn = selRow?.turn_id ?? selId;
  // A turn outside the recent list has no number.
  const no = selTurn ? (noOf.get(selTurn) ?? null) : null;
  const ev = useTurnEvents(showsTurnDetail ? selRow : null, src);
  const items = useTurnItems(selRow, live && showsTurnDetail && src == null && plugins.personal_agent);
  const turn = useMemo(
    () => (selRow && ev.data ? buildTurn({ row: selRow, events: ev.data.events, skew: ev.data.skew_ms ?? {}, items: items.data ?? [], mems: facts.data?.get(selRow.turn_id) ?? [], learned: learnedOf(src, selRow.turn_id) }) : null),
    [selRow, ev.data, items.data, facts.data, src],
  );

  // An event that came while the lanes were being read is past that read's window: read once more after it.
  const laneMissed = useRef(false);
  const onItem = useCallback((kind: 'trace' | 'decision', it: WireDiagItem) => {
    if (kind !== 'trace') return;
    if (qc.isFetching({ queryKey: ['trace-lane-events'] }) > 0) laneMissed.current = true;
    else void qc.invalidateQueries({ queryKey: ['trace-lane-events'] });
    if (UPDATES_LIST.has(it.kind)) void qc.invalidateQueries({ queryKey: ['chat-trace-rows'] });
    if (it.turn_id === selTurn) {
      void qc.invalidateQueries({ queryKey: ['trace-turn-text', it.trace_id] });
      if (it.kind === 'turn.settled') void qc.invalidateQueries({ queryKey: ['chat-run-items', selTurn] });
    }
  }, [qc, selTurn]);
  useDiagStream(live && src == null, onItem, () => {
    void qc.invalidateQueries({ queryKey: ['chat-trace-rows'] });
    void qc.invalidateQueries({ queryKey: ['trace-turn-text'] });
    void qc.invalidateQueries({ queryKey: ['trace-lane-events'] });
  });

  const needsLogs = tab === 'logs' || (showsTurnDetail && selRow !== null);
  const logs = useLogs(needsLogs, tab === 'logs' && !still);
  const app = useQuery({ queryKey: ['diag', 'app'], queryFn: () => getBridge().app.info(), enabled: tab === 'logs' });
  const [f, setF] = useState<LogFilters>(() => ({ on: isLogId(srcParam) ? [srcParam] : null, levels: DEFAULT_LEVELS, q: '', win: null, follow: true, pausedAt: 0 }));
  const onF = useCallback((patch: Partial<LogFilters>) => setF((x) => ({ ...x, ...patch })), []);
  useEffect(() => {
    if (isLogId(srcParam)) onF({ on: [srcParam] });
  }, [srcParam, onF]);
  const [sel, setSel] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const now = appNow();
  const lanes = useQuery({ queryKey: ['trace-lane-events'], queryFn: () => laneStretch(appNow()), enabled: live && tab === 'lanes' });
  useEffect(() => {
    if (lanes.isFetching || !laneMissed.current) return;
    laneMissed.current = false;
    void qc.invalidateQueries({ queryKey: ['trace-lane-events'] });
  }, [lanes.isFetching, qc]);
  // The lanes' right edge moves when a read brings something new, else once a minute: any other redraw leaves the marks in place.
  const [laneNow, setLaneNow] = useState(now);
  const [laneData, setLaneData] = useState(lanes.data);
  if (laneData !== lanes.data) {
    setLaneData(lanes.data);
    setLaneNow(now);
  }
  useEffect(() => {
    if (tab !== 'lanes') return;
    setLaneNow(appNow());
    if (still) return;
    const id = setInterval(() => setLaneNow(appNow()), 60_000);
    return () => clearInterval(id);
  }, [tab, still]);
  const laneEvents = state === 'empty' ? [] : (lanes.data ?? []);
  const laneSt: ChartStatus = state === 'loading' || (live && lanes.isPending) ? 'loading' : state === 'error' || lanes.isError ? 'error' : 'ok';

  const copy = useCallback((text: string, done: string) => {
    getBridge().clipboard.writeText(text).then(() => toast(done)).catch((e: unknown) => toast(tr('page.copyFailed', { reason: shellFailure(e) }), { severity: 'danger' }));
  }, [toast, tr]);
  const reveal = () => {
    getBridge().app.action('reveal_logs').then(() => toast(revealText(tr('page.revealed')))).catch((e: unknown) => toast(revealText(tr('page.revealFailed', { reason: shellFailure(e) })), { severity: 'danger' }));
  };
  const copySel = () => sel.size > 0 && copy(logReport(logs.lines.filter((l) => sel.has(l.key)), app.data ?? null), tr('page.copiedLines', { count: sel.size }));

  const start = selRow ? isoToMs(selRow.started_at) : 0;
  const win = selRow ? { no, t0: start - 2000, t1: start + selRow.duration_ms + 3000 } : null;
  const related = showsTurnDetail && win && logs.status === 'ok'
    ? logs.lines.filter((l) => l.at != null && l.at >= win.t0 && l.at <= win.t1 && (l.level === 'err' || l.level === 'warn'))
      .sort((a, b) => (a.level === b.level ? 0 : a.level === 'err' ? -1 : 1)).slice(0, 4)
    : [];
  const toLogs = () => {
    if (!win) return;
    setF((x) => ({ ...x, win, levels: { err: true, warn: true, info: true, dbg: true }, on: null, follow: false,
      pausedAt: logs.status === 'ok' ? logs.last : Number.MAX_SAFE_INTEGER }));
    put({ tab: 'logs' });
  };
  const turnById = useMemo(() => new Map(all.map((r) => [r.turn_id, r])), [all]);
  // A log line names a turn by its id or by its trace id's prefix; each id is looked up once per list.
  const recordOf = useMemo(() => {
    const found = new Map<string, WireTraceTurn | undefined>();
    return (id: string) => {
      if (!found.has(id)) found.set(id, turnById.get(id) ?? all.find((x) => x.trace_id.startsWith(id)));
      return found.get(id);
    };
  }, [all, turnById]);
  const turnNo = useCallback((id: string) => {
    const r = recordOf(id);
    return r ? (noOf.get(r.turn_id) ?? null) : null;
  }, [recordOf, noOf]);
  const toTurn = (id: string) => {
    const r = recordOf(id);
    if (!r) return;
    setRes('all');
    setQ('');
    setGroup('all');
    put({ tab: 'turns', turn: r.turn_id });
    setDrawer(true);
  };
  const onSelect = (ks: readonly string[], range: boolean) => {
    const shown = shownLines(logs, f).map((l) => l.key);
    const k = ks[ks.length - 1]!;
    if (range && anchor.current) {
      const at = [shown.indexOf(anchor.current), shown.indexOf(ks[0]!), shown.indexOf(k)].sort((x, y) => x - y);
      if (at[0]! >= 0) setSel(new Set([...sel, ...shown.slice(at[0], at[2]! + 1)]));
    } else {
      setSel(sel.size === ks.length && ks.every((x) => sel.has(x)) ? new Set() : new Set(ks));
      anchor.current = k;
    }
    if (f.follow) onF({ follow: false, pausedAt: logs.last });
  };

  // Esc: a menu closes itself; then out of a field, then clear the picked lines; only then 主页. Open steps stay open.
  const latest = useRef({ tab, sel });
  latest.current = { tab, sel };
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || overlayOpen()) return;
      const l = latest.current;
      const stop = () => (e.preventDefault(), e.stopPropagation());
      if (isTyping(document.activeElement)) return stop(), (document.activeElement as HTMLElement).blur();
      if (l.tab === 'logs' && l.sel.size) return stop(), setSel(new Set());
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, []);
  const keyed = useRef<(e: KeyboardEvent) => void>(() => {});
  keyed.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || pageKeysOff(e)) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && tab === 'logs' && sel.size && !window.getSelection()?.toString()) {
      e.preventDefault();
      copySel();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && tab === 'logs') {
      e.preventDefault();
      setSel(new Set(shownLines(logs, f).map((l) => l.key)));
      if (f.follow) onF({ follow: false, pausedAt: logs.last });
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '/') {
      e.preventDefault();
      (tab === 'logs' ? logSearch : turnSearch).current?.focus();
    } else if (tab === 'logs' && e.key === 'End') {
      e.preventDefault();
      onF({ follow: true });
    } else if (tab === 'turns' && ['ArrowDown', 'ArrowUp', 'j', 'k'].includes(e.key)) {
      const list = visibleTurns(all, noOf, q, group, res);
      const i = list.findIndex((r) => r.turn_id === selTurn);
      const next = list[Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowDown' || e.key === 'j' ? 1 : -1)))];
      if (!next) return;
      e.preventDefault();
      put({ turn: next.turn_id });
    }
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keyed.current(e);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  const listSt: ChartStatus = state === 'loading' || (live && rows.isPending) ? 'loading' : state === 'error' || rows.isError ? 'error' : 'ok';
  const detailSt: ChartStatus = listSt !== 'ok' ? listSt : !selRow ? (exact.isFetching ? 'loading' : exact.isError ? 'error' : 'empty') : ev.isError ? 'error' : ev.isPending ? 'loading' : 'ok';
  const [dayStart, dayEnd] = dayRange(now);
  const { lines: logLines, sources: logSources } = logs;
  const today = useMemo(() => {
    if (tab !== 'logs') return { lines: 0, errors: 0 };
    const ids = new Set(f.on ?? filledSources({ sources: logSources }));
    let lines = 0, errors = 0;
    for (const line of logLines) {
      if (!ids.has(line.source) || line.at === null || line.at < dayStart || line.at >= dayEnd) continue;
      lines += 1;
      if (line.level === 'err') errors += 1;
    }
    return { lines, errors };
  }, [tab, f.on, logLines, logSources, dayStart, dayEnd]);
  const lamp: [VisualStateKey, string] = tab === 'logs'
    ? logs.status === 'missing' || logs.status === 'error' ? ['broken', tr('page.readFailed')] : !f.follow ? ['stopped', tr('common:status.paused')] : ['ok', tr('page.live')]
    : tab === 'lanes' && lanes.isError ? ['broken', tr('page.readFailed')]
    : listSt === 'error' ? ['broken', isOffline(rows.error) ? tr('page.agentdDown') : tr('page.readFailed')] : ['ok', tr('page.live')];
  const conv = selRow?.conversation_id ?? null;
  const detail = (
    <TurnDetail
      row={selRow}
      no={no}
      turn={turn}
      st={detailSt}
      error={listSt === 'error' ? rows.error : selRow ? ev.error : exact.error}
      emptyText={turnParam ? tr('page.noEvents') : all.length ? tr('page.pickTurn') : tr('page.turnHere')}
      convTitle={conv ? (convs.data?.get(conv) ?? null) : null}
      related={related}
      onRetry={() => void (listSt === 'error' ? rows.refetch() : selRow ? ev.refetch() : selId != null && exact.refetch())}
      onOpenChat={conv && selTurn ? () => jump({ page: 'chat', conv, turn: selTurn }) : null}
      onLogs={toLogs}
      onCopy={copy}
    />
  );

  return (
    <div className={t.page} data-page="diag" data-tab={tab} data-state={state ?? 'ok'}>
      <span className={t.wm} aria-hidden="true">{tab === 'logs' ? 'LOG' : 'TRACE'}</span>
      <PageHeaderSlot
        tabs={tabs}
        right={
          <span className={bs.reads}>
            {tab === 'logs' && logs.status === 'ok' && (
              <>
                <span className={bs.long}>{tr('page.today')}</span>
                <Trans t={tr} i18nKey="page.todayLines" count={today.lines} values={{ n: today.lines.toLocaleString(intlLocale()) }} components={{ num: <b /> }} />
                <span className={bs.sl} />
                <Trans t={tr} i18nKey="page.todayErrors" count={today.errors} components={{ num: <b data-bad={today.errors > 0 || undefined} /> }} />
              </>
            )}
            <span role="status">
              <StatusLamp state={lamp[0]} label={lamp[1]} />
            </span>
          </span>
        }
      />
      <BottomBarSlot
        lead={
          <span aria-hidden="true">
            <Kbd
              variant="bar"
              held
              items={[
                { keys: ['Q', 'E'], label: tr('page.keys.tabs') },
                ...(tab === 'lanes'
                  ? [{ keys: ['←', '→'], label: tr('page.keys.event') }]
                  : tab === 'turns'
                    ? [{ keys: ['↑', '↓'], label: tr('page.keys.turn') }, { keys: ['↵'], label: tr('page.keys.expand'), more: true }]
                    : [{ keys: ['/'], label: tr('common:actions.search') }, { keys: ['End'], label: tr('page.keys.latest'), more: true }, { keys: ['⇧', tr('page.keys.click')], label: tr('page.keys.multi'), more: true }]),
                { keys: ['esc'], label: tr('common:nav.home') },
              ].map((it: KbdItem) => ({ ...it, keys: it.keys.map((k) => keyText(k)) }))}
            />
          </span>
        }
        actions={
          tab === 'lanes' ? undefined : tab === 'turns' ? (
            selRow ? (
              <>
                <span className={bs.note}>{no != null ? tr('page.turnLogs', { no }) : tr('page.thisTurnLogs')}</span>
                <Btn variant="ghost" icon="file" onClick={toLogs}>{tr('page.viewLogs')}</Btn>
              </>
            ) : undefined
          ) : (
            <>
              <Btn variant="ghost" icon="copy" disabled={sel.size === 0} disabledReason={tr('page.pickLinesFirst')} onClick={copySel}>{sel.size ? tr('page.copyLines', { count: sel.size }) : tr('page.copySelected')}</Btn>
              <Btn variant="secondary" tail="folder" onClick={reveal}>{revealText(tr('page.reveal'))}</Btn>
            </>
          )
        }
      />
      {tab === 'lanes' ? (
        <LaneView events={laneEvents} st={laneSt} error={lanes.error} now={laneNow} onRetry={() => void lanes.refetch()} />
      ) : tab === 'turns' ? (
        <div className={t.turns}>
          <TurnList
            rows={all}
            noOf={noOf}
            sel={selRow?.turn_id ?? selId}
            st={listSt}
            error={rows.error}
            q={q}
            group={group}
            res={res}
            searchRef={turnSearch}
            onQ={setQ}
            onGroup={setGroup}
            onRes={setRes}
            onPick={(id) => {
              put({ turn: id });
              setDrawer(true);
            }}
            onRetry={() => void rows.refetch()}
            onChat={() => jump({ page: 'chat' })}
          />
          {narrow ? (
            <Sheet open={drawer && selId != null} title={no != null ? tr('page.turnTitle', { no }) : tr('detail.label')} head="close" width={640} closeLabel={tr('page.closeTurn')} onClose={() => setDrawer(false)}>
              {detail}
            </Sheet>
          ) : (
            detail
          )}
        </div>
      ) : (
        <LogView logs={logs} f={f} sel={sel} now={now} searchRef={logSearch} turnNo={turnNo} onF={onF} onSelect={onSelect} onTurn={toTurn} onCopy={copy} />
      )}
    </div>
  );
}
