import { memo, useCallback, useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MmdEntry } from '../../bridge';
import { minSec } from '../../domain/time';
import { Empty, SecHead, Skel } from '../../ui';
import { DarkRow } from '../../ui/game';
import { motionImportReason } from '../../features/character/labels';
import { useRowWindow } from './useRowWindow';
import styles from './Library.module.css';

/** Why `character` cannot play the dance; null while nothing is known against it. */
export const notPlayable = (e: MmdEntry, character: string): string | null => (e.failed[character] === undefined ? null : motionImportReason(e.failed[character], undefined));

/** The dances the search keeps. */
export function found(entries: MmdEntry[], query: string): MmdEntry[] {
  const q = query.trim().toLowerCase();
  return q ? entries.filter((e) => [e.title, e.role, e.project].some((x) => x?.toLowerCase().includes(q))) : entries;
}

interface LibraryProps {
  data: MmdEntry[] | undefined;
  failed: boolean;
  current: string;
  sel: string | undefined;
  onPick: (e: MmdEntry) => void;
  /** `found` of the read's entries. */
  rows: MmdEntry[];
  /** A row's place in the setlist, 1-based. */
  queue: ReadonlyMap<string, number>;
  onAdd: (id: string) => void;
  /** Why the setlist takes no dance now; null when it does. */
  addOff: string | null;
  onKey: (e: MmdEntry, key: string) => boolean;
  open: (e: MmdEntry) => ReactNode;
  action: ReactNode;
  empty: ReactNode;
  under: ReactNode;
}

export const length = (s: number) => minSec(Math.round(s));

interface RowProps {
  e: MmdEntry;
  why: string | null;
  on: boolean;
  place: number | undefined;
  addOff: string | null;
  act: { pick: (e: MmdEntry) => void; add: (id: string) => void; key: (e: MmdEntry, k: KeyboardEvent<HTMLLIElement>) => void };
  children: ReactNode;
}

const Row = memo(function Row({ e, why, on, place, addOff, act, children }: RowProps) {
  const { t } = useTranslation(['mmd', 'game']);
  return (
    <li className={styles.row} role="group" aria-label={e.title} data-row="" data-mmd={e.id} data-failed={why != null || undefined} data-selected={on || undefined} onKeyDown={(k) => act.key(e, k)}>
      <DarkRow
        kind="dance"
        mark={why != null ? 'warn' : 'play'}
        selected={on}
        onPress={() => act.pick(e)}
        title={<span className={styles.nm} title={e.title}>{e.title}</span>}
        chips={[
          ...(e.hasCamera ? [{ label: t('library.camera') }] : []),
          { label: t(e.hasBgm ? 'library.music' : 'library.noMusic'), off: !e.hasBgm },
          ...(e.hasFace ? [{ label: t('library.lipSync') }] : []),
        ]}
        label={
          why != null ? (
            <span className={styles.why} title={why}>
              {why}
            </span>
          ) : undefined
        }
        len={length(e.durationS)}
        end={
          place !== undefined ? (
            <>
              <span className={styles.queued}>{t('game:darkRow.queued', { n: place })}</span>
              <span className={`${styles.queue} num`} aria-hidden="true">
                {place}
              </span>
            </>
          ) : why == null ? (
            <button type="button" className={styles.add} aria-label={t('library.add')} aria-disabled={addOff != null || undefined} title={addOff ?? undefined} onClick={() => addOff == null && act.add(e.id)}>
              +
            </button>
          ) : undefined
        }
      />
      {children}
    </li>
  );
});

export function Library(p: LibraryProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const list = useRef<HTMLUListElement>(null);
  const d = p.data;
  const { rows } = p;
  const near = useRowWindow(list, rows.length);
  const latest = useRef(p);
  latest.current = p;
  const pick = useCallback((e: MmdEntry) => latest.current.onPick(e), []);
  const add = useCallback((id: string) => latest.current.onAdd(id), []);
  const key = useCallback((e: MmdEntry, k: KeyboardEvent<HTMLLIElement>) => {
    if (!(k.target as HTMLElement).matches('button[aria-pressed]')) return;
    const { rows, sel, onPick, onKey } = latest.current;
    const by = k.key === 'ArrowDown' ? 1 : k.key === 'ArrowUp' ? -1 : 0;
    if (by) {
      const next = rows[rows.indexOf(e) + by];
      k.preventDefault();
      if (!next) return;
      onPick(next);
      list.current?.querySelector<HTMLButtonElement>(`[data-mmd="${next.id}"] button[aria-pressed]`)?.focus();
    } else if (e.id === sel && onKey(e, k.key)) k.preventDefault();
  }, []);
  const act = useRef({ pick, add, key }).current;
  // An import or a link picks a dance that may be out of sight.
  useEffect(() => {
    list.current?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' });
  }, [p.sel]);

  const head = (action: ReactNode = p.action) => (
    <>
      <div className={styles.hd}>
        <SecHead variant="panel" title={t('library.shared')} {...(d && d.length > 0 ? { count: d.length } : {})} hue="ink" />
        {action}
      </div>
      {p.under}
    </>
  );
  if (!d)
    return (
      <>
        {head()}
        <Skel rows={4} still={p.failed} />
      </>
    );
  if (d.length === 0)
    return (
      <>
        {head(null)}
        <Empty icon="upload" title={t('library.emptyTitle')} desc={t('library.emptyDesc')} action={p.empty} />
      </>
    );

  // The rows near the visible part, and the selected one, which holds the focus and its inspector, with those the arrow keys go to.
  const at = rows.findIndex((e) => e.id === p.sel);
  const drawn = [...new Set([...Array.from({ length: Math.max(0, near.to - near.from) }, (_, i) => near.from + i), ...(at >= 0 ? [at - 1, at, at + 1] : [])])]
    .filter((i) => i >= 0 && i < rows.length).sort((a, b) => a - b);
  const out: ReactNode[] = [];
  let next = 0;
  const gap = (to: number) => {
    // A flex gap stands beside it too.
    if (to > next) out.push(<li key={`gap-${next}`} role="none" aria-hidden="true" style={{ height: `calc(${(to - next) * near.pitch}px - var(--ef-sp-5))` }} />);
    next = to + 1;
  };
  for (const i of drawn) {
    gap(i);
    const e = rows[i]!, on = i === at;
    out.push(
      <Row key={e.id} e={e} why={notPlayable(e, p.current)} on={on} place={p.queue.get(e.id)} addOff={p.addOff} act={act}>
        {on && p.open(e)}
      </Row>,
    );
  }
  gap(rows.length);
  return (
    <>
      {head()}
      <div className={styles.scroll}>
        <ul ref={list} className={styles.list} aria-label={t('library.dances')}>
          {out}
        </ul>
      </div>
    </>
  );
}
