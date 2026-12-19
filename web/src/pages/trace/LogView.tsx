import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { LogLevel, LogSourceId } from '../../bridge/logs';
import { keyText } from '../../bridge/platformText';
import { Btn, Empty, IconBtn, Menu, type MenuItem, MoreLines, Row, SearchField, SecHead } from '../../ui';
import { GameFrame, GameSeg } from '../../ui/game';
import { clockOf, dayOf } from './data';
import { LevelMark } from './Glyphs';
import { levelName, LOG_IDS, logName, type Logs, type Seq } from './useLogs';
import g from './Logs.module.css';
import ra from './Rail.module.css';
import t from './Trace.module.css';

export interface LogFilters {
  /** Sources shown; null until the sources are read (then every one that has lines). */
  on: LogSourceId[] | null;
  levels: Record<LogLevel, boolean>;
  q: string;
  /** 只看第 N 轮前后: the turn's time window, ms. */
  win: { no: number; t0: number; t1: number } | null;
  follow: boolean;
  /** The last line a paused view shows. */
  pausedAt: number;
}

export const DEFAULT_LEVELS: Record<LogLevel, boolean> = { err: true, warn: true, info: true, dbg: false };
const LEVELS: readonly LogLevel[] = ['err', 'warn', 'info', 'dbg'];

/** Sources that hold lines: the ones on by default. */
export const filledSources = ({ sources }: Pick<Logs, 'sources'>) => sources.filter((s) => s.exists && s.bytes > 0).map((s) => s.id);

export function shownLines(logs: Logs, f: LogFilters): Seq[] {
  const on = new Set(f.on ?? filledSources(logs));
  const q = f.q.toLowerCase();
  return logs.lines.filter((l) => on.has(l.source) && f.levels[l.level] && (f.follow || l.seq <= f.pausedAt) && (!f.win || (l.at != null && l.at >= f.win.t0 && l.at <= f.win.t1))
    && (!q || l.text.toLowerCase().includes(q) || l.more.some((m) => m.toLowerCase().includes(q))));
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

export interface LogViewProps {
  logs: Logs;
  f: LogFilters;
  sel: ReadonlySet<string>;
  now: number;
  searchRef: RefObject<HTMLInputElement | null>;
  /** The ordinal of the turn a line names, by turn_id or trace_id. */
  turnNo: (id: string) => number | null;
  onF: (patch: Partial<LogFilters>) => void;
  onSelect: (key: string, range: boolean) => void;
  onTurn: (id: string) => void;
  onCopy: (text: string, done: string) => void;
}

export function LogView({ logs, f, sel, now, searchRef, turnNo, onF, onSelect, onTurn, onCopy }: LogViewProps) {
  const { t: tr } = useTranslation(['trace', 'common']);
  const ll = useRef<HTMLDivElement>(null);
  const [folds, setFolds] = useState<ReadonlySet<string>>(new Set());
  const on = new Set(f.on ?? filledSources(logs));
  const lines = shownLines(logs, f);
  const dirs = logs.dirs;
  const fresh = f.follow ? 0 : logs.lines.filter((l) => l.seq > f.pausedAt && on.has(l.source)).length;
  useLayoutEffect(() => {
    if (f.follow && ll.current) ll.current.scrollTop = ll.current.scrollHeight;
  }, [f.follow, lines.length, logs.status]);
  // Scrolling up stops following, as a terminal's tail does.
  useEffect(() => {
    const el = ll.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.deltaY < 0 && f.follow) onF({ follow: false, pausedAt: logs.last });
    };
    el.addEventListener('wheel', wheel, { passive: true });
    return () => el.removeEventListener('wheel', wheel);
  }, [f.follow, logs.last, onF]);

  const errs = (id: LogSourceId) => logs.lines.filter((l) => l.source === id && l.level === 'err').length;
  const count = (l: LogLevel) => logs.lines.filter((x) => x.level === l && on.has(x.source)).length;
  const toggle = (id: LogSourceId, alt: boolean) => onF({ on: alt ? [id] : on.has(id) ? [...on].filter((x) => x !== id) : [...on, id] });
  const info = (id: LogSourceId) => logs.sources.find((s) => s.id === id);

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
    const out: ReactNode[] = [];
    let day = '';
    let prevTurn: string | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i]!;
      // The same words again from the same source fold into one line with ×N.
      let times = 1;
      while (i + times < lines.length && lines[i + times]!.source === l.source && lines[i + times]!.text === l.text && lines[i + times]!.level === l.level) times += 1;
      const last = lines[i + times - 1]!;
      i += times - 1;
      if (last.at != null && dayOf(last.at) !== day) {
        day = dayOf(last.at);
        out.push(<div key={`d${day}`} className={g.ld}>{day}</div>);
        prevTurn = null;
      }
      const no = last.turn ? turnNo(last.turn) : null;
      const open = folds.has(last.key);
      out.push(
        <div
          key={last.key}
          className={g.ln}
          data-l={last.level}
          data-key={last.key}
          data-sel={sel.has(last.key) || undefined}
          onMouseDown={(e) => {
            if ((e.target as Element).closest('button')) return;
            if (e.shiftKey) e.preventDefault();
            onSelect(last.key, e.shiftKey);
          }}
        >
          <span className={g.tm}>
            {last.at != null ? clockOf(last.at) : '—'}
            {last.at != null && <i>{clockOf(last.at, true).slice(8)}</i>}
          </span>
          <span className={g.so} title={logName(last.source)}>
            {logName(last.source)}
          </span>
          <span className={g.lvm} title={levelName(last.level)}>
            <LevelMark l={last.level} />
          </span>
          <span className={g.ms}>
            {mark(last.text, f.q)}
            {times > 1 && <span className={g.x}>×{times}</span>}
            {last.more.length > 0 && (
              <>
                {open && last.more.map((m, k) => <span key={k} className={g.tb}>{mark(m, f.q)}</span>)}
                <MoreLines total={last.more.length + 1} open={open} onToggle={() => setFolds((s) => { const n = new Set(s); if (n.has(last.key)) n.delete(last.key); else n.add(last.key); return n; })} />
              </>
            )}
          </span>
          <span className={g.tn}>
            {last.turn && no != null && (last.turn === prevTurn ? <span className={g.tcont} aria-hidden="true" /> : (
              <Btn variant="text" size="sm" onClick={() => onTurn(last.turn!)}>
                {tr('logs.view.turnLink', { no })}
              </Btn>
            ))}
          </span>
        </div>,
      );
      prevTurn = last.turn;
    }
    if (f.follow) out.push(<div key="tail" className={g.tail}><i aria-hidden="true" />{tr('logs.view.tail')}</div>);
    body = out;
  }

  const levels = LEVELS.filter((l) => f.levels[l]).length;
  const filled = filledSources(logs);
  const fewer = f.on != null && (f.on.length !== filled.length || f.on.some((id) => !filled.includes(id)));
  const levelItems: MenuItem[] = [
    { kind: 'head', label: tr('logs.view.levelsHead') },
    ...LEVELS.map((l): MenuItem => ({ kind: 'item', label: l === 'err' || l === 'warn' ? `${levelName(l)} ${count(l)}` : levelName(l), checked: f.levels[l], onSelect: () => onF({ levels: { ...f.levels, [l]: !f.levels[l] } }) })),
  ];
  return (
    <div className={t.logs}>
      <aside className={ra.rail} aria-label={tr('logs.view.sources')}>
        <SecHead title={tr('logs.view.sources')} count={on.size} right={tr('logs.view.total', { count: LOG_IDS.length })} info={tr('logs.view.altHint', { key: keyText('⌥') })} />
        <div className={ra.srcs}>
          {LOG_IDS.map((id) => {
            const s = info(id);
            const e = errs(id);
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
                <span className={ra.lbl}>{tr('logs.view.uiDir')}</span>{dirs.web.replace(/^.*?(Library|AppData)/, '~/$1')}
              </span>
              <IconBtn icon="copy" size="sm" label={`${tr('common:actions.copy')} ${tr('logs.view.uiDir')}`} onClick={() => onCopy(dirs.web, tr('logs.view.copiedUiPath'))} />
            </div>
          </div>
        )}
      </aside>
      <GameFrame label={tr('common:nav.logs')}>
        <section className={g.main}>
          <div className={g.tool}>
            <span className={g.q}>
              <SearchField value={f.q} label={tr('logs.view.search')} placeholder={tr('logs.view.search')} inputRef={searchRef} shortcut={keyText('⌘F')} onChange={(q) => onF({ q, follow: false, pausedAt: f.follow ? logs.last : f.pausedAt })} />
            </span>
            <span className={g.srcdd}>
              <Menu label={tr('logs.view.sourcesShown', { on: on.size, all: LOG_IDS.length })} icon="tune" narrowed={fewer} items={[{ kind: 'head', label: tr('logs.view.sources') }, ...LOG_IDS.map((id): MenuItem => ({ kind: 'item', label: `${logName(id)} │ ${info(id)?.file ?? id}`, checked: on.has(id), onSelect: () => toggle(id, false) }))]} />
            </span>
            <Menu label={tr('logs.view.levelsShown', { on: levels, all: LEVELS.length })} narrowed={LEVELS.some((l) => f.levels[l] !== DEFAULT_LEVELS[l])} items={levelItems} />
            {f.win && (
              <Btn variant="secondary" size="sm" tail="close" onClick={() => onF({ win: null })}>
                {tr('logs.view.aroundTurn', { no: f.win.no })}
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

