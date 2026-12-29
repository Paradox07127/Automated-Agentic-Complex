import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CompactCtx, DescCtx, useCompact } from './compact';
import { InfoTip } from './InfoTip';
import styles from './SRow.module.css';

export { BtnSizeCtx, useCompact } from './compact';

export interface SRowProps {
  id: string;
  title: string;
  /** A mark before the title. */
  lead?: ReactNode;
  subtitle?: ReactNode;
  desc?: ReactNode;
  descTone?: 'attention' | 'bad' | 'ok' | undefined;
  tip?: string | undefined;
  marks?: ReactNode;
  control: ReactNode;
  indent?: boolean | undefined;
  tall?: boolean | undefined;
  wrap?: boolean | undefined;
  tone?: 'dark' | undefined;
  selected?: boolean | undefined;
  disabled?: boolean | undefined;
  disabledReason?: string | undefined;
  className?: string | undefined;
  children?: ReactNode;
  [data: `data-${string}`]: string | boolean | undefined;
}

interface FootNote {
  id: string;
  title: string;
  desc: ReactNode;
  tone: SRowProps['descTone'];
}

type From = 'point' | 'select';
type Report = (from: From, id: string, note: FootNote | null) => void;

const ReportCtx = createContext<Report | null>(null);
const NoteCtx = createContext<FootNote | null>(null);

export interface SRowFootScopeProps {
  children: ReactNode;
}

export function SRowFootScope({ children }: SRowFootScopeProps) {
  // Every row pointed at, the latest last: one hovered while another holds focus gives the line back to it on leave.
  const [notes, setNotes] = useState<{ point: FootNote[]; select: FootNote | null }>({ point: [], select: null });
  const report = useCallback<Report>(
    (from, id, note) =>
      setNotes((was) => {
        if (from === 'point') {
          const rest = was.point.filter((n) => n.id !== id);
          if (note == null && rest.length === was.point.length) return was;
          return { ...was, point: note ? [...rest, note] : rest };
        }
        if (note == null && was.select?.id !== id) return was;
        return { ...was, select: note };
      }),
    [],
  );
  return (
    <ReportCtx.Provider value={report}>
      <NoteCtx.Provider value={notes.point.at(-1) ?? notes.select}>
        <div className={styles.scope} data-stub="SRowFootScope">
          {children}
        </div>
      </NoteCtx.Provider>
    </ReportCtx.Provider>
  );
}

export interface SRowCompactScopeProps {
  children: ReactNode;
  /** Where the rows' descriptions go. */
  desc?: 'under' | 'tip';
}

export function SRowCompactScope({ children, desc }: SRowCompactScopeProps) {
  const outer = useContext(DescCtx);
  return (
    <CompactCtx.Provider value>
      <DescCtx.Provider value={desc ?? outer}>{children}</DescCtx.Provider>
    </CompactCtx.Provider>
  );
}

export function SRowFoot() {
  const note = useContext(NoteCtx);
  return (
    <p className={styles.foot} data-stub="SRowFoot" data-tone={note?.tone} aria-hidden="true" title={note && typeof note.desc === 'string' ? note.desc : undefined}>
      {note && (
        <>
          <b>{note.title}</b>
          <span>{note.desc}</span>
        </>
      )}
    </p>
  );
}

export function SRow({ id, title, lead, subtitle, desc, descTone, tip, marks, control, indent, tall, wrap, tone, selected, disabled, disabledReason, className, children, ...data }: SRowProps) {
  const scope = useContext(ReportCtx);
  const compact = useCompact();
  // A row marked data-keep-description keeps it in the row rather than in the foot line; a tone can come with a switch flip, so it does not.
  const where = useContext(DescCtx);
  const report = data['data-keep-description'] || where !== 'row' ? null : scope;
  // Only plain words: what a row says of its state stays in sight.
  const folded = where === 'tip' && typeof desc === 'string' && !descTone && !data['data-keep-description'];
  const said = folded ? [desc, tip].filter(Boolean).join(' ') : tip;
  const descId = `set-${id}-desc`;
  const note = useMemo(() => (desc != null ? { id, title, desc, tone: descTone } : null), [id, title, desc, descTone]);

  useEffect(() => {
    if (!report || !selected || !note) return;
    report('select', note.id, note);
    return () => report('select', note.id, null);
  }, [report, selected, note]);
  useEffect(() => () => report?.('point', id, null), [report, id]);
  // The row is pointed at while it is hovered or holds focus; either one alone keeps it in the foot line.
  const at = useRef({ hover: false, focus: false });
  useEffect(() => {
    if (report && (at.current.hover || at.current.focus)) report('point', id, note);
  }, [report, id, note]);

  const start = (how: 'hover' | 'focus') => {
    at.current[how] = true;
    if (note) report?.('point', id, note);
  };
  const end = (how: 'hover' | 'focus') => {
    at.current[how] = false;
    if (!at.current.hover && !at.current.focus) report?.('point', id, null);
  };

  return (
    <div
      id={`set-${id}`}
      role="group"
      aria-labelledby={`set-${id}-title`}
      aria-describedby={desc != null ? descId : undefined}
      aria-disabled={disabled || undefined}
      title={disabled ? disabledReason : undefined}
      className={className ? `${styles.row} ${className}` : styles.row}
      data-stub="SRow"
      data-nav-target={`set-${id}`}
      {...data}
      data-sub={indent || undefined}
      data-tall={tall || undefined}
      data-sel={selected || undefined}
      data-foot={scope ? '' : undefined}
      data-compact={compact || undefined}
      data-theme={tone}
      onMouseEnter={() => start('hover')}
      onMouseLeave={() => end('hover')}
      onFocus={() => start('focus')}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && end('focus')}
    >
      <div className={styles.lab}>
        <div className={styles.tt}>
          {lead}
          <span id={`set-${id}-title`} title={disabled && disabledReason ? undefined : title}>
            {title}
          </span>
          {said && <InfoTip>{said}</InfoTip>}
          {marks}
        </div>
        {subtitle != null && (
          <div className={styles.st} title={typeof subtitle === 'string' ? subtitle : undefined}>
            {subtitle}
          </div>
        )}
        {desc != null && (where === 'row' || folded) && (
          <div id={descId} className={report || folded ? styles.vh : styles.d} data-tone={descTone} title={!report && typeof desc === 'string' ? desc : undefined}>
            {desc}
          </div>
        )}
      </div>
      <div className={styles.ctl} data-wrap={wrap || undefined} inert={disabled || undefined}>
        {control}
      </div>
      {desc != null && where !== 'row' && !folded && (
        <div id={descId} className={styles.under} data-tone={descTone}>
          {desc}
        </div>
      )}
      {children != null && <div className={styles.extra}>{children}</div>}
    </div>
  );
}
