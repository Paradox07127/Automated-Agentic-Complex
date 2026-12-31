import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { DanceList } from '../../../../protocol/ui-bridge/dances.mts';
import { letters, NAME_MAX, nameOk } from '../../../../protocol/ui-bridge/motion.mts';
import { stepTab } from '../../ui';
import { ShelfGlyph } from './ShelfGlyph';
import type { Drop } from './useShelfDrag';
import styles from './ShelfTabs.module.css';

interface ShelfTabsProps {
  /** The tab shown; `queue` shows none of them. */
  place: string;
  lists: DanceList[];
  /** The dances of each tab still in the library; null until read. */
  count: (place: string) => number | null;
  name: (place: string) => string;
  /** The list whose name is being typed. */
  naming: string | null;
  to: Drop | null;
  onOpen: (place: string) => void;
  onNaming: (list: string | null) => void;
  onRename: (list: string, name: string) => void;
  onMenu: (place: string, x: number, y: number) => void;
  onPress: (list: DanceList, e: PointerEvent) => void;
  onNew: () => void;
}

/** 全部, 收藏 and the user's lists, and the key for a new one; dances are dropped on each but 全部. */
export function ShelfTabs({ place, lists, count, name, naming, to, onOpen, onNaming, onRename, onMenu, onPress, onNew }: ShelfTabsProps) {
  const { t } = useTranslation('mmd');
  const strip = useRef<HTMLDivElement>(null);
  const tabs = ['all', 'favorites', ...lists.map((l) => l.id)];
  const over = to && 'on' in to ? to.on : null;
  useEffect(() => {
    strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [place]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const tab = (e.target as HTMLElement).dataset.tab;
    if (tab === undefined) return;
    if (e.key === 'F2' && lists.some((l) => l.id === tab)) {
      e.preventDefault();
      return onNaming(tab);
    }
    const next = tabs[stepTab(e.key, tabs.indexOf(tab), tabs.length) ?? -1];
    if (next === undefined) return;
    e.preventDefault();
    onOpen(next);
    strip.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
  };

  return (
    <div className={styles.line}>
      <div ref={strip} className={styles.strip} role="tablist" aria-label={t('shelf.tabs')} data-page-tabs="" onKeyDown={onKey} onWheel={(e) => void (e.currentTarget.scrollLeft += e.deltaY)}>
        {tabs.map((tab) => {
          const list = lists.find((l) => l.id === tab), n = count(tab);
          if (list && naming === tab)
            return (
              <NameField
                key={tab}
                name={list.name}
                onDone={(next) => {
                  onNaming(null);
                  if (next !== null && next !== list.name) onRename(tab, next);
                }}
              />
            );
          return (
            <button
              key={tab}
              type="button"
              role="tab"
              className={styles.tab}
              data-tab={tab}
              data-drop={tab === 'all' ? undefined : tab}
              data-over={over === tab || undefined}
              data-mark={to && 'mark' in to && to.mark === tab ? (to.late ? 'after' : 'before') : undefined}
              aria-selected={place === tab}
              tabIndex={place === tab || (place === 'queue' && tab === 'all') ? 0 : -1}
              title={name(tab)}
              onClick={() => onOpen(tab)}
              onDoubleClick={() => list && onNaming(tab)}
              onContextMenu={(e) => {
                e.preventDefault();
                onMenu(tab, e.clientX, e.clientY);
              }}
              onPointerDown={(e) => list && onPress(list, e)}
            >
              <span>{name(tab)}</span>
              {n !== null && <small>{n}</small>}
            </button>
          );
        })}
      </div>
      <button type="button" className={styles.plus} data-drop="new" data-over={over === 'new' || undefined} aria-label={t('shelf.newList')} title={t('shelf.newList')} onClick={onNew}>
        <ShelfGlyph name="plus" />
      </button>
    </div>
  );
}

/** A list's name while it is typed: Enter or leaving it keeps the name, Esc or an empty one the old. */
function NameField({ name, onDone }: { name: string; onDone: (name: string | null) => void }) {
  const { t } = useTranslation('mmd');
  const [text, setText] = useState(name);
  const field = useRef<HTMLInputElement>(null);
  // Leaving the page takes the focus as well.
  const done = useRef(false);
  const end = (keep: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(keep && nameOk(text) ? text.trim() : null);
  };
  useEffect(() => field.current?.select(), []);
  return (
    <input
      ref={field}
      autoFocus
      className={styles.name}
      aria-label={t('shelf.nameLabel')}
      value={text}
      onChange={(e) => setText(letters(e.currentTarget.value).slice(0, NAME_MAX).join(''))}
      onBlur={() => end(true)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return;
        e.preventDefault();
        end(e.key === 'Enter');
      }}
    />
  );
}
