import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { keyText, shortDir } from '../../bridge/platformText';
import { Btn, Empty, IconBtn, Menu, type MenuItem, MoreLines, Row, SearchField, SecHead } from '../../ui';
import { GameFrame, GameSeg } from '../../ui/game';
import { localMidnight } from '../../domain';
import { clockOf, dayOf } from './data';
import { LevelMark } from './Glyphs';
import { foldRun } from './logReport';
import { levelName, logIds, logName, type Logs, type Seq } from './useLogs';
import type { LogLevel, LogSourceId } from '../../../../protocol/ui-bridge/shell.mts';
import g from './Logs.module.css';
import ra from './Rail.module.css';
import t from './Trace.module.css';

export interface LogFilters {
  /** Sources shown; null until the sources are read (then every one that has lines). */
  on: LogSourceId[] | null;
  levels: Record<LogLevel, boolean>;
  q: string;
  /** 只看第 N 轮前后: the turn's time window, ms. */
  win: { no: number | null; t0: number; t1: number } | null;
  follow: boolean;
  /** The last line a paused view shows. */
  pausedAt: number;
}

export const DEFAULT_LEVELS: Record<LogLevel, boolean> = { err: true, warn: true, info: true, dbg: false };
const LEVELS: readonly LogLevel[] = ['err', 'warn', 'info', 'dbg'];
/** How far above the list's bottom still counts as at the tail; scroll positions can be fractional. */
const AT_TAIL_PX = 16;

/** Sources that hold lines: the ones on by default. */
export const filledSources = ({ sources }: Pick<Logs, 'sources'>) => sources.filter((s) => s.exists && s.bytes > 0).map((s) => s.id);

export function shownLines(logs: Logs, f: LogFilters): Seq[] {
  const on = new Set(f.on ?? filledSources(logs));
  const q = f.q.toLowerCase();
  return logs.lines.filter((l) => on.has(l.source) && f.levels[l.level] && (f.follow || l.seq <= f.pausedAt) && (!f.win || (l.at != null && l.at >= f.win.t0 && l.at <= f.win.t1))
    && (!q || l.text.toLowerCase().includes(q) || l.more.some((m) => m.toLowerCase().includes(q))));
}

/** The local day `at` falls in: [its midnight, the next midnight). */
export function dayRange(at: number): [number, number] {
  const d = new Date(localMidnight(at));
  const start = d.getTime();
  d.setDate(d.getDate() + 1);
  return [start, d.getTime()];
}

const size = (b: number) => (b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);

function mark(text: string, q: string): ReactNode {
  if (!q) return text;
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

type LogEntry =
  | { kind: 'day'; key: string; day: string }
  | { kind: 'line'; key: string; line: Seq; times: number; contTurn: boolean };

const DayRow = memo(function DayRow({ day }: { day: string }) {
  return <div className={g.ld}>{day}</div>;
});

interface LogRowProps {
  line: Seq;
  times: number;
  q: string;
  selected: boolean;
  open: boolean;
  turnNoValue: number | null;
  contTurn: boolean;
  onSelect: (key: string, range: boolean) => void;
  onTurn: (id: string) => void;
  onToggleFold: (key: string) => void;
}

const LogRow = memo(function LogRow({ line, times, q, selected, open, turnNoValue, contTurn, onSelect, onTurn, onToggleFold }: LogRowProps) {
  const { t: tr } = useTranslation('trace');
  const handleMouseDown = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if ((e.target as Element).closest('button')) return;
      if (e.shiftKey) e.preventDefault();
      onSelect(line.key, e.shiftKey);
    },
    [line.key, onSelect],
  );
  const handleToggle = useCallback(() => onToggleFold(line.key), [line.key, onToggleFold]);
  const handleTurn = useCallback(() => {
    if (line.turn) onTurn(line.turn);
  }, [line.turn, onTurn]);
  return (
    <div
      className={g.ln}
      data-l={line.level}
      data-key={line.key}
      data-sel={selected || undefined}
      onMouseDown={handleMouseDown}
    >
      <span className={g.tm}>
        {line.at != null ? clockOf(line.at) : '—'}
        {line.at != null && <i>{clockOf(line.at, true).slice(8)}</i>}
      </span>
      <span className={g.so} title={logName(line.source)}>
        {logName(line.source)}
      </span>
      <span className={g.lvm} title={levelName(line.level)}>
        <LevelMark l={line.level} />
      </span>
      <span className={g.ms}>
        {mark(line.text, q)}
        {times > 1 && <span className={g.x}>×{times}</span>}
        {line.more.length > 0 && (
          <>
            {open && line.more.map((m, k) => <span key={k} className={g.tb}>{mark(m, q)}</span>)}
            <MoreLines total={line.more.length + 1} open={open} onToggle={handleToggle} />
          </>
        )}
      </span>
      <span className={g.tn}>
        {line.turn && turnNoValue != null && (contTurn ? <span className={g.tcont} aria-hidden="true" /> : (
          <Btn variant="text" size="sm" onClick={handleTurn}>
            {tr('logs.view.turnLink', { no: turnNoValue })}
          </Btn>
        ))}
      </span>
    </div>
  );
});

export interface LogViewProps {
  logs: Logs;
  f: LogFilters;
  sel: ReadonlySet<string>;
  now: number;
  searchRef: RefObject<HTMLInputElement | null>;
  /** The ordinal of the turn a line names, by turn_id or trace_id. */
  turnNo: (id: string) => number | null;
  onF: (patch: Partial<LogFilters>) => void;
  /** The keys of every line the clicked row holds; a folded row holds several. */
  onSelect: (keys: readonly string[], range: boolean) => void;
  onTurn: (id: string) => void;
  onCopy: (text: string, done: string) => void;
}

export function LogView({ logs, f, sel, now, searchRef, turnNo, onF, onSelect, onTurn, onCopy }: LogViewProps) {
  const { t: tr } = useTranslation(['trace', 'common']);
  const ll = useRef<HTMLDivElement>(null);
  const [folds, setFolds] = useState<ReadonlySet<string>>(new Set());
  const [hidden, setHidden] = useState(() => document.visibilityState === 'hidden');
  useEffect(() => {
    const sync = () => setHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  const handlersRef = useRef({ onSelect, onTurn });
  handlersRef.current = { onSelect, onTurn };
  /** A folded row's key (its last line's) to the keys of every line it holds. */
  const members = useRef<ReadonlyMap<string, string[]>>(new Map());
  const handleSelect = useCallback((key: string, range: boolean) => handlersRef.current.onSelect(members.current.get(key) ?? [key], range), []);
  const handleTurn = useCallback((id: string) => handlersRef.current.onTurn(id), []);
  const handleToggleFold = useCallback((key: string) => {
    setFolds((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  }, []);

  const filled = useMemo(() => filledSources(logs), [logs.sources]);
  const on = useMemo(() => new Set(f.on ?? filled), [f.on, filled]);
  const lines = useMemo(
    () => shownLines(logs, f),
    [logs.lines, logs.sources, f.on, f.levels, f.q, f.win, f.follow, f.pausedAt],
  );
  const dirs = logs.dirs;
  const ids = logIds();
  const sourceById = useMemo(() => new Map(logs.sources.map((s) => [s.id, s])), [logs.sources]);
  const errsBySource = useMemo(() => {
    const map = new Map<LogSourceId, number>();
    for (const l of logs.lines) {
      if (l.level === 'err') map.set(l.source, (map.get(l.source) ?? 0) + 1);
    }
    return map;
  }, [logs.lines]);
  const { countByLevel, fresh } = useMemo(() => {
    const counts: Record<LogLevel, number> = { err: 0, warn: 0, info: 0, dbg: 0 };
    for (const l of logs.lines) {
      if (on.has(l.source)) counts[l.level] += 1;
    }
    const nextFresh = f.follow ? 0 : shownLines(logs, { ...f, follow: true }).filter((l) => l.seq > f.pausedAt).length;
    return { countByLevel: counts, fresh: nextFresh };
  }, [logs.lines, logs.sources, on, f]);
  const entries = useMemo<LogEntry[]>(() => {
    const out: LogEntry[] = [];
    const held = new Map<string, string[]>();
    let day: [number, number] = [0, 0];
    let prevTurn: string | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const times = foldRun(lines, i);
      const last = lines[i + times - 1]!;
      if (times > 1) held.set(last.key, lines.slice(i, i + times).map((l) => l.key));
      i += times - 1;
      if (last.at != null && (last.at < day[0] || last.at >= day[1])) {
        day = dayRange(last.at);
        const text = dayOf(last.at);
        out.push({ kind: 'day', key: `d${text}`, day: text });
        prevTurn = null;
      }
      out.push({ kind: 'line', key: last.key, line: last, times, contTurn: last.turn != null && last.turn === prevTurn });
      prevTurn = last.turn;
    }
    members.current = held;
    return out;
  }, [lines]);

  // A full buffer drops a line for each new one, so the count alone does not show that lines came.
  const tail = lines[lines.length - 1]?.seq;
  useLayoutEffect(() => {
    if (f.follow && ll.current) ll.current.scrollTop = ll.current.scrollHeight;
  }, [f.follow, tail, lines.length, logs.status]);
  // Scrolling up stops following, as a terminal's tail does: by wheel, scroll bar or keys.
  useEffect(() => {
    const el = ll.current;
    if (!el) return;
    const stop = () => onF({ follow: false, pausedAt: logs.last });
    const wheel = (e: WheelEvent) => {
      if (e.deltaY < 0 && f.follow) stop();
    };
    const scroll = () => {
      if (f.follow && el.scrollHeight - el.scrollTop - el.clientHeight > AT_TAIL_PX) stop();
    };
    el.addEventListener('wheel', wheel, { passive: true });
    el.addEventListener('scroll', scroll, { passive: true });
    return () => {
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('scroll', scroll);
    };
  }, [f.follow, logs.last, onF]);

  const toggle = (id: LogSourceId, alt: boolean) => onF({ on: alt ? [id] : on.has(id) ? [...on].filter((x) => x !== id) : [...on, id] });
  const info = (id: LogSourceId) => sourceById.get(id);

  let body: ReactNode;
  if (logs.status === 'missing' || logs.status === 'error')
    body = (
      <Empty
        size="compact"
        title={tr('logs.view.readFailed')}
        desc={logs.status === 'missing' ? tr('logs.view.noApi') : (logs.error ?? tr('logs.view.hostSilent'))}
        action={logs.status === 'error' ? <Btn variant="secondary" size="sm" icon="refresh" onClick={logs.retry}>{tr('common:actions.retry')}</Btn> : undefined}
      />
    );
  else if (logs.status === 'loading') body = Array.from({ length: 14 }, (_, i) => <div key={i} className={`${t.skel} ${g.skl}`} />);
  else if (lines.length === 0)
    body = (
      <Empty
        size="compact"
        title={f.q ? tr('logs.view.noMatch', { q: f.q }) : tr('logs.view.noneFiltered')}
        action={<Btn variant="secondary" size="sm" onClick={() => onF({ q: '', win: null, levels: DEFAULT_LEVELS, on: null })}>{tr('logs.view.clearFilters')}</Btn>}
      />
    );
  else {
    body = (
      <>
        {entries.map((entry) =>
          entry.kind === 'day' ? (
            <DayRow key={entry.key} day={entry.day} />
          ) : (
            <LogRow
              key={entry.key}
              line={entry.line}
              times={entry.times}
              q={f.q}
              selected={sel.has(entry.line.key)}
              open={folds.has(entry.line.key)}
              turnNoValue={entry.line.turn ? turnNo(entry.line.turn) : null}
              contTurn={entry.contTurn}
              onSelect={handleSelect}
              onTurn={handleTurn}
              onToggleFold={handleToggleFold}
            />
          ),
        )}
        {f.follow && <div key="tail" className={g.tail}><i aria-hidden="true" />{tr('logs.view.tail')}</div>}
      </>
    );
  }

  const levels = LEVELS.filter((l) => f.levels[l]).length;
  const fewer = f.on != null && (f.on.length !== filled.length || f.on.some((id) => !filled.includes(id)));
  const levelItems: MenuItem[] = [
    { kind: 'head', label: tr('logs.view.levelsHead') },
    ...LEVELS.map((l): MenuItem => ({ kind: 'item', label: l === 'err' || l === 'warn' ? `${levelName(l)} ${countByLevel[l]}` : levelName(l), checked: f.levels[l], onSelect: () => onF({ levels: { ...f.levels, [l]: !f.levels[l] } }) })),
  ];
  return (
    <div className={t.logs}>
      <aside className={ra.rail} aria-label={tr('logs.view.sources')} data-hidden={hidden || undefined}>
        <SecHead title={tr('logs.view.sources')} count={on.size} right={tr('logs.view.total', { count: ids.length })} info={tr('logs.view.altHint', { key: keyText('⌥') })} />
        <div className={ra.srcs}>
          {ids.map((id) => {
            const s = info(id);
            const e = errsBySource.get(id) ?? 0;
            const empty = !s || !s.exists || s.bytes === 0;
            const when = s?.mtime != null ? (now - s.mtime < 60_000 ? tr('logs.view.justNow') : clockOf(s.mtime).slice(0, 5)) : null;
            return (
              <Row
                key={id}
                height="compact"
                title={<span className={empty ? ra.miss : undefined}>{logName(id)}</span>}
                sub={<span className={empty ? ra.miss : undefined}>{[s?.file ?? id, s ? size(s.bytes) : null, !empty ? when : null].filter(Boolean).join(' │ ')}</span>}
                right={
                  <span className={ra.ec} data-z={e === 0 || undefined}>
                    {e > 0 ? (
                      <>
                        <LevelMark l="err" />
                        {e}
                      </>
                    ) : empty ? tr('logs.view.empty') : '—'}
                  </span>
                }
                tip={tr('logs.view.sourceTip', { file: s?.file ?? id, key: keyText('⌥') })}
                selected={on.has(id)}
                onClick={(ev) => toggle(id, ev.altKey)}
              />
            );
          })}
        </div>
        {dirs && (
          <div className={ra.where}>
            <div className={ra.path} title={dirs.support}>
              <span>
                <span className={ra.lbl}>{tr('logs.view.dir')}</span>…/{dirs.support.split(/[\\/]/).slice(-2).join('/')}
              </span>
              <IconBtn icon="copy" size="sm" label={`${tr('common:actions.copy')} ${tr('logs.view.dir')}`} onClick={() => onCopy(dirs.support, tr('logs.view.copiedDir'))} />
            </div>
            <div className={ra.path} title={dirs.web}>
              <span>
                <span className={ra.lbl}>{tr('logs.view.uiDir')}</span>{shortDir(dirs.web)}
              </span>
              <IconBtn icon="copy" size="sm" label={`${tr('common:actions.copy')} ${tr('logs.view.uiDir')}`} onClick={() => onCopy(dirs.web, tr('logs.view.copiedUiPath'))} />
            </div>
          </div>
        )}
      </aside>
      <GameFrame label={tr('common:nav.logs')}>
        <section className={g.main} data-hidden={hidden || undefined}>
          <div className={g.tool}>
            <span className={g.q}>
              <SearchField value={f.q} label={tr('logs.view.search')} placeholder={tr('logs.view.search')} inputRef={searchRef} shortcut={keyText('⌘F')} onChange={(q) => onF({ q, follow: false, pausedAt: f.follow ? logs.last : f.pausedAt })} />
            </span>
            <span className={g.srcdd}>
              <Menu label={tr('logs.view.sourcesShown', { on: on.size, all: ids.length })} icon="tune" narrowed={fewer} items={[{ kind: 'head', label: tr('logs.view.sources') }, ...ids.map((id): MenuItem => ({ kind: 'item', label: `${logName(id)} │ ${info(id)?.file ?? id}`, checked: on.has(id), onSelect: () => toggle(id, false) }))]} />
            </span>
            <Menu label={tr('logs.view.levelsShown', { on: levels, all: LEVELS.length })} narrowed={LEVELS.some((l) => f.levels[l] !== DEFAULT_LEVELS[l])} items={levelItems} />
            {f.win && (
              <Btn variant="secondary" size="sm" tail="close" onClick={() => onF({ win: null })}>
                {f.win.no != null ? tr('logs.view.aroundTurn', { no: f.win.no }) : tr('logs.view.aroundThisTurn')}
              </Btn>
            )}
            <span className={g.sp} />
            <GameSeg
              label={tr('logs.view.follow')}
              value={f.follow ? 'follow' : 'pause'}
              options={[{ value: 'follow', label: tr('logs.view.followLatest') }, { value: 'pause', label: tr('common:actions.pause') }]}
              onChange={(v) => onF(v === 'follow' ? { follow: true } : { follow: false, pausedAt: f.follow ? logs.last : f.pausedAt })}
            />
          </div>
          <div ref={ll} className={g.ll} role="log" aria-live="off" aria-label={tr('logs.view.lines')}>
            {body}
          </div>
          <span className={g.cap} aria-hidden="true">
            <i />
            AIC // LOG // {on.size} SOURCES // LOCAL ONLY
          </span>
          {!f.follow && fresh > 0 && logs.status === 'ok' && (
            <span className={g.pill}>
              <Btn variant="primary" size="sm" icon="chevd" onClick={() => onF({ follow: true })}>
                {tr('logs.view.paused', { count: fresh })}
              </Btn>
            </span>
          )}
        </section>
      </GameFrame>
    </div>
  );
}

