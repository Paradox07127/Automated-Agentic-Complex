import { minSec } from '../../domain/time';
import { shellReason } from '../../domain/errorText';
import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MmdEntry, MmdListResult } from '../../bridge';
import { Btn, Empty, Chips, SecHead, Skel } from '../../ui';
import { DarkRow, StateGlyph, StatusLamp } from '../../ui/game';
import { motionImportReason } from '../../features/character/labels';
import i18next from '../../i18n';
import styles from './Library.module.css';

type MmdState = MmdEntry['characters'][number];

const PENDING: MmdState = { id: '', state: 'pending', reason: null };

export const stateOf = (e: MmdEntry, character: string): MmdState => e.characters.find((c) => c.id === character) ?? PENDING;

export const notBaked = (s: MmdState): string | null => (s.state === 'baked' ? null : s.state === 'failed' ? motionImportReason(s.reason ?? '', undefined) : i18next.t('mmd:library.awaitingSync'));

export type MmdFilter = 'all' | 'ready';

const FILTERS: readonly MmdFilter[] = ['all', 'ready'];

/** The rows a filter chip and the search keep. The chips are drawn (`tabs`) only when she can play some dances and not others; else every row stays. */
export function filtered(entries: MmdEntry[], current: string, filter: MmdFilter, query: string): { rows: MmdEntry[]; tabs: boolean } {
  const ready = entries.filter((e) => stateOf(e, current).state === 'baked');
  const tabs = ready.length > 0 && ready.length < entries.length;
  const q = query.trim().toLowerCase();
  const rows = tabs && filter === 'ready' ? ready : entries;
  return { rows: q ? rows.filter((e) => [e.title, e.role, e.project].some((x) => x?.toLowerCase().includes(q))) : rows, tabs };
}

interface LibraryProps {
  data: MmdListResult | undefined;
  /** What `mmd.list` threw; null when it answered. */
  error: unknown;
  onRetry: () => void;
  current: string;
  sel: string | undefined;
  onPick: (e: MmdEntry) => void;
  /** `filtered` of the read's entries. */
  shown: { rows: MmdEntry[]; tabs: boolean };
  filter: MmdFilter;
  onFilter: (f: MmdFilter) => void;
  /** A row's right end: its place in her list (yellow, 1-based), its +, or nothing. */
  place: (e: MmdEntry) => { queue: number } | { onAdd: () => void; off: string | null } | null;
  onKey: (e: MmdEntry, key: string) => boolean;
  open: (e: MmdEntry) => ReactNode;
  action: ReactNode;
  empty: ReactNode;
  under: ReactNode;
}

export const length = (s: number) => minSec(Math.round(s));

export function ReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  return (
    <div className={styles.err} role="alert">
      <StatusLamp onDark wrap state="failed" label={message} />
      <Btn size="sm" icon="refresh" onClick={onRetry}>
        {t('common:actions.retry')}
      </Btn>
    </div>
  );
}

export function Library(p: LibraryProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const list = useRef<HTMLUListElement>(null);
  const d = p.data;
  const head = (filter?: ReactNode, action: ReactNode = p.action) => (
    <>
      <div className={styles.hd}>
        <SecHead variant="panel" title={t('library.shared')} {...(d?.ok && d.entries.length > 0 ? { count: d.entries.length } : {})} hue="ink" />
        {filter}
        {action}
      </div>
      {p.under}
    </>
  );
  if (p.error !== null || d?.ok === false)
    return (
      <>
        {head()}
        <ReadError
          message={t('library.readFailed', {
            reason:
              p.error === null && d?.ok === false
                ? motionImportReason(d.reason, d.detail)
                : shellReason(p.error),
          })}
          onRetry={p.onRetry}
        />
      </>
    );
  if (!d)
    return (
      <>
        {head()}
        <Skel rows={4} />
      </>
    );
  if (d.entries.length === 0)
    return (
      <>
        {head(undefined, null)}
        <Empty icon="upload" title={t('library.emptyTitle')} desc={t('library.emptyDesc')} action={p.empty} />
      </>
    );

  const { rows, tabs } = p.shown;

  const onKeyDown = (e: MmdEntry, i: number) => (k: KeyboardEvent<HTMLLIElement>) => {
    if (!(k.target as HTMLElement).matches('button[aria-pressed]')) return;
    const by = k.key === 'ArrowDown' ? 1 : k.key === 'ArrowUp' ? -1 : 0;
    if (by) {
      const next = rows[i + by];
      k.preventDefault();
      if (!next) return;
      p.onPick(next);
      list.current?.querySelector<HTMLButtonElement>(`[data-mmd="${next.id}"] button[aria-pressed]`)?.focus();
    } else if (e.id === p.sel && p.onKey(e, k.key)) k.preventDefault();
  };

  return (
    <>
      {head(
        tabs && (
          <Chips
            label={t('library.filter')}
            value={p.filter}
            options={FILTERS.map((x) => ({ value: x, label: t(x === 'all' ? 'library.all' : 'library.playable') }))}
            onPick={(v) => p.onFilter(v as MmdFilter)}
          />
        ),
      )}
      <ul ref={list} className={styles.list} aria-label={t('library.dances')}>
        {rows.map((e, i) => {
          const s = stateOf(e, p.current);
          const why = notBaked(s);
          const on = e.id === p.sel;
          const end = p.place(e);
          return (
            <li key={e.id} className={styles.row} role="group" aria-label={e.title} data-mmd={e.id} data-state={s.state} data-selected={on || undefined} onKeyDown={onKeyDown(e, i)}>
              <DarkRow
                kind="dance"
                mark={s.state === 'failed' ? 'warn' : 'play'}
                selected={on}
                onPress={() => p.onPick(e)}
                title={<span className={styles.nm} title={e.title}>{e.title}</span>}
                chips={[
                  ...(e.hasCamera ? [{ label: t('library.camera') }] : []),
                  { label: t(e.hasBgm ? 'library.music' : 'library.noMusic'), off: !e.hasBgm },
                  ...(e.hasFace ? [{ label: t('library.lipSync') }] : []),
                ]}
                label={
                  s.state === 'pending' ? (
                    <span className={styles.wait}>
                      <StateGlyph shape="ring" size={10} />
                      {why}
                    </span>
                  ) : s.state === 'failed' ? (
                    <span className={styles.why} title={why ?? undefined}>
                      {why}
                    </span>
                  ) : undefined
                }
                len={length(e.durationS)}
                end={
                  end && ('queue' in end ? (
                    <>
                      <span className={styles.queued}>{i18next.t('game:darkRow.queued', { n: end.queue })}</span>
                      <span className={`${styles.queue} num`} aria-hidden="true">
                        {end.queue}
                      </span>
                    </>
                  ) : (
                    <button type="button" className={styles.add} aria-label={t('library.add')} aria-disabled={end.off != null || undefined} title={end.off ?? undefined} onClick={() => end.off == null && end.onAdd()}>
                      +
                    </button>
                  ))
                }
              />
              {on && p.open(e)}
            </li>
          );
        })}
      </ul>
    </>
  );
}
