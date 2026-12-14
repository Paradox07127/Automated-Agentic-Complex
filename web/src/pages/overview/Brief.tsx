// The briefing's two parts: a section (grey bar, title, count block) and its deep grey rows; every list on the page uses them.
import { useId, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import b from './Brief.module.css';

export interface SecProps {
  title: string;
  /** The count block after the title; undefined while it is read. */
  count?: number | undefined;
  /** Right after the title, in the meta ink (the day's line). */
  after?: ReactNode;
  /** At the head's right end. */
  right?: ReactNode;
  nav?: string | undefined;
  children?: ReactNode;
}

/** A section: its head's left edge is the page's one title line, with or without a count. */
export function Sec({ title, count, after, right, nav, children }: SecProps) {
  return (
    <section className={b.sec} aria-label={title} data-nav-target={nav}>
      <header className={b.head}>
        <h3 className={b.t}>{title}</h3>
        {count != null && <span className={`${b.n} num`}>{count}</span>}
        {after != null && <span className={b.after}>{after}</span>}
        {right && <span className={b.right}>{right}</span>}
      </header>
      {children}
    </section>
  );
}

export interface DRowProps {
  title: ReactNode;
  /** After the title in the meta ink; it gives way first. */
  sub?: ReactNode;
  /** The full sub as a tooltip when `sub` is not plain text. */
  subTitle?: string | undefined;
  /** At the right end; its own buttons stay above the row's. */
  end?: ReactNode;
  /** danger and fail: a red left edge; run: the running blue one. */
  tone?: 'danger' | 'fail' | 'run' | undefined;
  /** The row's name for a screen reader; its title and sub by default. */
  label?: string | undefined;
  onClick?: (() => void) | undefined;
  /** Opened under the row by the row itself. */
  body?: ReactNode;
  /** Nowhere to open: dimmed, and its sub says why. */
  disabled?: boolean | undefined;
  [data: `data-${string}`]: string | number | boolean | undefined;
}

/** One deep grey row, dark in both themes: title, sub, end; the whole row opens what it names or its body. */
export function DRow({ title, sub, subTitle, end, tone, label, onClick, body, disabled, ...data }: DRowProps) {
  const hit = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  const bodyId = `${id}b`;
  const opens = body != null;
  const hasSub = sub != null && sub !== false;
  const act = disabled ? undefined : opens ? () => setOpen(!open) : onClick;
  // A click anywhere on the row is the row's, except on the end's own buttons.
  const press = (e: MouseEvent<HTMLDivElement>) => {
    const btn = (e.target as Element).closest('button');
    if (act && (!btn || btn === hit.current)) act();
  };
  return (
    <div className={b.item} data-open={(opens && open) || undefined}>
      <div {...data} className={b.row} data-theme="dark" data-tone={tone} aria-disabled={disabled || undefined} onClick={press}>
        {act && <button ref={hit} type="button" className={b.hit} aria-label={label} aria-labelledby={label ? undefined : hasSub ? `${id}t ${id}s` : `${id}t`} aria-expanded={opens ? open : undefined} aria-controls={opens && open ? bodyId : undefined} />}
        {opens && <i className={b.chev} aria-hidden="true" />}
        <span id={`${id}t`} className={b.title} title={typeof title === 'string' ? title : undefined}>
          {title}
        </span>
        {hasSub && (
          <span id={`${id}s`} className={b.sub} title={typeof sub === 'string' ? sub : subTitle}>
            {sub}
          </span>
        )}
        {end != null && end !== false && <span className={b.end}>{end}</span>}
      </div>
      {opens && open && (
        <div id={bodyId} className={b.body}>
          {body}
        </div>
      )}
    </div>
  );
}

/** A list of rows; past `cap` the rest fold under one 「另有 N 项」 row. */
export function DRows<T>({ list, cap = 3, row, more }: { list: readonly T[]; cap?: number; row: (x: T) => ReactNode; more?: (rest: readonly T[]) => string }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const shown = list.length > cap + 1 ? list.slice(0, cap) : list;
  const rest = list.slice(shown.length);
  return (
    <div className={b.rows}>
      {shown.map(row)}
      {rest.length > 0 && <DRow title={t('running.more', { count: rest.length })} sub={more?.(rest)} body={<div className={b.rows}>{rest.map(row)}</div>} />}
    </div>
  );
}

/** The red tag of a dangerous request. */
export function DangerTag({ children }: { children: string }) {
  return <span className={b.danger}>{children}</span>;
}
