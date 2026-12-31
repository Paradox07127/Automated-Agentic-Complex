import { memo, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MmdEntry } from '../../bridge';
import { minSec } from '../../domain/time';
import { ShelfGlyph } from './ShelfGlyph';
import styles from './ShelfRow.module.css';

/** What a row asks of the shelf; the same object for every draw. */
export interface RowActs {
  click: (id: string, e: MouseEvent) => void;
  press: (id: string, e: PointerEvent) => void;
  play: (id: string) => void;
  camera: (e: MmdEntry) => void;
  favorite: (id: string) => void;
  menu: (id: string, x: number, y: number) => void;
}

interface ShelfRowProps {
  e: MmdEntry;
  /** Its place in the list, from 1, of `count`. */
  n: number;
  count: number;
  /** On the stage or the desktop, and moving there. */
  on: boolean;
  playing: boolean;
  selected: boolean;
  tabStop: boolean;
  favorite: boolean;
  /** Why the character cannot play it. */
  why: string | null;
  playOff: string | null;
  editOff: string | null;
  /** Where a drag would land beside it. */
  mark: 'before' | 'after' | undefined;
  act: RowActs;
  children: ReactNode;
}

export const ShelfRow = memo(function ShelfRow({ e, n, count, on, playing, selected, tabStop, favorite, why, playOff, editOff, mark, act, children }: ShelfRowProps) {
  const { t } = useTranslation('mmd');
  const off = why ?? playOff;
  return (
    <li className={styles.item} role="none" data-row="" data-mark={mark}>
      <div
        className={styles.row}
        data-theme="dark"
        role="option"
        data-dance={e.id}
        aria-label={e.title}
        aria-selected={selected}
        aria-current={on || undefined}
        aria-posinset={n}
        aria-setsize={count}
        aria-description={why ?? undefined}
        data-dim={why != null || undefined}
        tabIndex={tabStop ? 0 : -1}
        title={why ?? undefined}
        onClick={(m) => act.click(e.id, m)}
        onDoubleClick={() => act.play(e.id)}
        onContextMenu={(m) => {
          m.preventDefault();
          act.menu(e.id, m.clientX, m.clientY);
        }}
        onPointerDown={(m) => act.press(e.id, m)}
      >
        {on && (
          <>
            <i className={styles.glow} aria-hidden="true" />
            <i className={styles.plate} aria-hidden="true">
              <i className={styles.wave} />
              <i className={styles.disc} />
            </i>
          </>
        )}
        <RowKey className={styles.no!} label={t('shelf.play')} off={off} onClick={() => act.play(e.id)}>
          {playing ? (
            <span className={styles.bars} data-bars="">
              <i />
              <i />
              <i />
            </span>
          ) : (
            <em>{n}</em>
          )}
          <ShelfGlyph name="play" />
        </RowKey>
        <span className={styles.title} title={why ?? e.title}>
          {e.title}
        </span>
        {e.ikOff && <span className={styles.ik}>{t('shelf.ikOff')}</span>}
        <RowKey className={`${styles.key} ${e.hasCamera ? styles.camera : styles.none}`} label={t('shelf.camera')} {...(e.hasCamera && { pressed: e.useCamera })}
          off={e.hasCamera ? editOff : t('shelf.hasNoCamera')} onClick={() => act.camera(e)}
        >
          <ShelfGlyph name="camera" />
        </RowKey>
        <span className={styles.length}>{minSec(e.durationS)}</span>
        <RowKey className={`${styles.key} ${styles.star}`} label={t('shelf.favorite')} pressed={favorite} onClick={() => act.favorite(e.id)}>
          <ShelfGlyph name="star" />
        </RowKey>
        <RowKey className={styles.key!} label={t('shelf.more')} onClick={(m) => {
            const r = m.currentTarget.getBoundingClientRect();
            act.menu(e.id, r.right - 200, r.bottom + 4);
          }}
        >
          <ShelfGlyph name="more" />
        </RowKey>
      </div>
      {children}
    </li>
  );
});

/** A key on a row: it leaves the focus on the list, and a press on it is none on the row. */
function RowKey({ className, label, pressed, off, onClick, children }: { className: string; label: string; pressed?: boolean; off?: string | null; onClick: (m: MouseEvent<HTMLButtonElement>) => void; children: ReactNode }) {
  return (
    <button
      type="button"
      className={className}
      tabIndex={-1}
      aria-label={label}
      aria-pressed={pressed}
      aria-disabled={off != null || undefined}
      title={off ?? label}
      onPointerDown={(m) => m.stopPropagation()}
      onMouseDown={(m) => m.preventDefault()}
      onDoubleClick={(m) => m.stopPropagation()}
      onClick={(m) => {
        m.stopPropagation();
        if (off == null) onClick(m);
      }}
    >
      {children}
    </button>
  );
}
