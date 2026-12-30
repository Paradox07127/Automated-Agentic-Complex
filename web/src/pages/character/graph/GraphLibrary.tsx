import { useMemo, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { keyText } from '../../../bridge/platformText';
import { Btn, Icon, SearchField } from '../../../ui';
import { ClipRow, GameSeg } from '../../../ui/game';
import { Poses } from './GraphNodes';
import { filterLibrary, type LibraryFilter, type LibraryItem } from './library';
import styles from './MotionGraph.module.css';

const SHOWN = 3;
export const DRAG_TYPE = 'application/x-motion-clip';

const KIND = { pose: 'base', game: 'game', imported: 'own', generated: 'own', trigger: 'trig' } as const;
const ICON = { pose: 'user', game: 'motions', imported: 'upload', generated: 'motion-new', trigger: 'trigger' } as const;

interface GraphLibraryProps {
  items: LibraryItem[];
  onPick: (item: LibraryItem) => void;
}

export function GraphLibrary({ items, onPick }: GraphLibraryProps) {
  const { t } = useTranslation('motions');
  const [filter, setFilter] = useState<LibraryFilter>('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<readonly string[]>([]);
  const groups = useMemo(() => filterLibrary(items, filter, query), [items, filter, query]);
  const drag = (e: DragEvent<HTMLButtonElement>, x: LibraryItem) => {
    e.dataTransfer.setData(DRAG_TYPE, x.id);
    e.dataTransfer.effectAllowed = 'copy';
  };
  const searching = query.trim() !== '';
  return (
    <aside className={styles.lib} aria-label={t('graph.library')}>
      <div className={styles.libHead}>
        <Icon name="grid" size={16} />
        <b>{t('graph.library')}</b>
        <span className={styles.count}>{items.length}</span>
      </div>
      <SearchField label={t('graph.search')} placeholder={t('graph.search')} shortcut={keyText('⌘F')} value={query} onChange={setQuery} />
      <GameSeg
        size="xs"
        width={178}
        label={t('graph.filterLabel')}
        value={filter}
        options={(['all', 'pose', 'clip', 'trigger'] as const).map((v) => ({ value: v, label: t(`graph.filter.${v}`) }))}
        onChange={(v) => setFilter(v as LibraryFilter)}
      />
      <div className={styles.libList}>
        {groups.map(({ group, items: list }) => {
          const shown = searching || open.includes(group) ? list : list.slice(0, SHOWN);
          return (
            <section key={group} className={styles.libGroup} aria-label={t(`graph.group.${group}`)}>
              <h3 className={styles.libGroupHead}>
                {t(`graph.group.${group}`)}
                <span className={styles.count}>{list.length}</span>
              </h3>
              {shown.map((x) => (
                <ClipRow
                  key={x.id}
                  kind={KIND[group]}
                  icon={ICON[group]}
                  name={x.name}
                  poses={x.clip && group !== 'imported' && group !== 'generated' ? <Poses from={x.clip.stance?.start} to={x.clip.stance?.end} only={group === 'pose'} /> : undefined}
                  length={x.segs ? t('graph.segCount', { count: x.segs }) : x.clip?.length_s != null && group !== 'pose' ? t('graph.libLength', { n: Math.round(x.clip.length_s * 10) / 10 }) : undefined}
                  onDragStart={!x.pool && group !== 'pose' ? (e) => drag(e, x) : undefined}
                  onClick={() => onPick(x)}
                  data-lib-item={x.id}
                />
              ))}
              {!searching && list.length > SHOWN && (
                <p className={styles.more}>
                  <Btn variant="text" size="xs" aria-expanded={open.includes(group)} onClick={() => setOpen(open.includes(group) ? open.filter((x) => x !== group) : [...open, group])}>
                    {open.includes(group) ? t('graph.less') : t('graph.expand', { count: list.length - SHOWN })}
                  </Btn>
                </p>
              )}
            </section>
          );
        })}
        {groups.length === 0 && searching && <p className={styles.more}>{t('graph.noMatch')}</p>}
      </div>
    </aside>
  );
}
