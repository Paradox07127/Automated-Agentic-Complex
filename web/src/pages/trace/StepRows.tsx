import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMs } from '../../domain';
import { RawFold } from '../../features/trace';
import { navigate } from '../../shell/nav';
import { Btn } from '../../ui';
import { ExpandRow, InTable, StatusLamp } from '../../ui/game';
import { LAMP, shapeLabel, type Shape } from './data';
import { StepMark } from './Glyphs';
import { longestOf, type Part, type Step, type Turn } from './steps';
import s from './Steps.module.css';
import t from './Trace.module.css';

export const parts = (p: Part[]) =>
  p.map((x, i) =>
    x.k === 'b' ? (
      <b key={i}>{x.t}</b>
    ) : x.k ? (
      <span key={i} data-k={x.k}>
        {x.t}
      </span>
    ) : (
      <span key={i}>{x.t}</span>
    ),
  );

const pct = (n: number, total: number) => `${Math.max(0, Math.min(100, (n / total) * 100))}%`;

function Body({ x, extra, onCopy }: { x: Step; extra: ReactNode; onCopy: (text: string) => void }) {
  const { t: tr } = useTranslation('trace');
  return (
    <div className={s.sb}>
      {x.mems && x.mems.length > 0 && (
        <div className={s.chips}>
          {x.mems.map((m) => (
            <Btn key={`${m.fresh ? 'n' : 'm'}${m.id}`} variant={m.fresh ? 'secondary' : 'ghost'} size="sm" icon={m.fresh ? 'plus' : 'g-memory'} onClick={() => navigate({ page: 'memory', view: 'about', sel: m.id })}>
              <span className={s.ct}>{m.fresh ? tr('stepRows.added', { text: m.text }) : m.text}</span>
            </Btn>
          ))}
        </div>
      )}
      {x.judge && (
        <div className={s.jg} role="list" aria-label={tr('steps.name.judge')}>
          {x.judge.map((j) => (
            <span key={j.label} role="listitem" style={{ display: 'contents' }}>
              <span>{j.label}</span>
              <i data-on={j.on || undefined} style={{ '--p': `${Math.round(j.p * 100)}%` } as CSSProperties} />
              <span className={t.num}>{j.p.toFixed(2)}</span>
              <em>{j.on ? tr('stepRows.picked') : ''}</em>
            </span>
          ))}
        </div>
      )}
      {x.kv.length > 0 && (
        <dl className={s.kv}>
          {x.kv.map(([k, v]) => (
            <div key={k} style={{ display: 'contents' }}>
              <dt>{k}</dt>
              <dd>{parts(v)}</dd>
            </div>
          ))}
        </dl>
      )}
      {extra}
      {x.raw && <RawFold rawLabel={x.raw.label} raw={x.raw.lines.join('\n')} defaultOpen={!!x.raw.open} onCopy={onCopy} />}
    </div>
  );
}

export interface StepRowsProps {
  turn: Turn;
  /** Drawn in the first failed step's body. */
  related: ReactNode;
  onCopy: (text: string) => void;
}

/** 经过's axis and rows (shared expandable rows; a failed step opens by itself); the longest step's bar in the accent colour, 首字 a diamond on 想. */
export function StepRows({ turn, related, onCopy }: StepRowsProps) {
  const { t: tr } = useTranslation('trace');
  const top = longestOf(turn.steps);
  const firstFail = turn.steps.find((x) => x.st === 'fail');
  const fails = turn.steps.filter((x) => x.st === 'fail').map((x) => x.id).join('\n');
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(fails.split('\n')));
  // A step that fails later (a running turn, or run items read after the events) opens once too; one the user closed stays closed.
  const opened = useRef(new Set(fails.split('\n')));
  useEffect(() => {
    const fresh = fails.split('\n').filter((id) => id && !opened.current.has(id));
    if (!fresh.length) return;
    for (const id of fresh) opened.current.add(id);
    setOpen((o) => new Set([...o, ...fresh]));
  }, [fails]);
  const total = turn.total;
  const toggle = (id: string, next: boolean) =>
    setOpen((o) => {
      const n = new Set(o);
      if (next) n.add(id);
      else n.delete(id);
      return n;
    });
  return (
    <div className={s.steps}>
      <div className={s.axis} aria-hidden="true">
        <span className={s.ax}>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <span key={f} style={{ left: `${f * 100}%` }} data-mid={(f > 0 && f < 1) || undefined}>
              {f === 0 ? '0' : formatMs(total * f)}
            </span>
          ))}
        </span>
      </div>
      <InTable.Provider value={true}>
        {turn.steps.map((x) => {
          const body = !!(x.raw || x.kv.length || x.mems?.length || x.judge || (x === firstFail && related != null));
          const c = x.st === 'fail' ? 'f' : x.st === 'cut' ? 'c' : x.st === 'wait' ? 'w' : x === top ? 'cr' : undefined;
          const sign: Shape | null = x.st === 'ok' ? null : x.st === 'wait' ? 'wait' : x.st;
          return (
            <ExpandRow
              key={x.id}
              open={open.has(x.id)}
              onToggle={(next) => toggle(x.id, next)}
              tone={x.st === 'fail' ? 'fail' : undefined}
              body={body ? <Body x={x} extra={x === firstFail ? related : null} onCopy={onCopy} /> : undefined}
            >
              <span className={s.t}>+{formatMs(x.t0)}</span>
              <span className={s.ib} data-sub={x.sub || undefined} data-s={x.st}>
                <StepMark i={x.icon} />
              </span>
              <span className={s.nm} data-step={x.id} data-sub={x.sub || undefined}>
                {x.name}
              </span>
              <span className={s.sm}>{parts(x.sum)}</span>
              <span>
                {/* An approval wait outgrows the cell in every language: it wraps, and the no-break space keeps the time whole on line two. */}
                {sign && <StatusLamp state={LAMP[sign]} label={sign === 'wait' ? tr('stepRows.waiting', { ms: formatMs(x.dur).replace(' ', '\u00a0') }) : shapeLabel(sign)} wrap />}
              </span>
              <span className={s.trk} title={`${formatMs(x.t0)} – ${formatMs(x.t0 + x.dur)}`}>
                {(x.dur > 0 || x.id === 'in') && <i data-c={c} style={{ left: pct(x.t0, total), width: `max(2px, ${pct(x.dur, total)})` }} />}
                {x.ttft != null && <b style={{ left: pct(x.ttft, total) }} title={tr('stepRows.firstToken', { ms: formatMs(x.ttft) })} />}
              </span>
              <span className={s.d}>{x.dur > 0 ? formatMs(x.dur) : '—'}</span>
            </ExpandRow>
          );
        })}
      </InTable.Provider>
    </div>
  );
}
