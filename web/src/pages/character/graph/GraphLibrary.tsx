import { useMemo, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, SearchField } from '../../../ui';
import { ClipRow, GameSeg } from '../../../ui/game';
import { Poses } from './GraphNodes';
import { filterLibrary, type LibraryFilter, type LibraryGroup, type LibraryItem } from './library';
import styles from './MotionGraph.module.css';

/** A group shows this many until a search narrows it: the stances all, the triggers four, the clips three. */
const SHOWN: Record<LibraryGroup, number> = { pose: Infinity, game: 3, imported: 3, generated: 3, trigger: 4 };
export const DRAG_TYPE = 'application/x-motion-clip';

const KIND = { pose: 'base', game: 'game', imported: 'own', generated: 'own', trigger: 'trig' } as const;
const ICON = { pose: 'user', game: 'hand', imported: 'upload', generated: 'star', trigger: 'bolt' } as const;

interface GraphLibraryProps {
  items: LibraryItem[];
  /** A press: a clip goes into the graph where the selection is; a stance or a trigger is shown. */
  onPick: (item: LibraryItem) => void;
}

/** 片段库：搜索、全部 / 姿态 / 片段 / 触发，分组列出；片段拖到画布上的缺口、片段或触发上插入，点一下用当前选中。 */
export function GraphLibrary({ items, onPick }: GraphLibraryProps) {
  const { t } = useTranslation('motions');
  const [filter, setFilter] = useState<LibraryFilter>('all');
  const [query, setQuery] = useState('');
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
      <SearchField look="capsule" label={t('graph.search')} placeholder={t('graph.search')} value={query} onChange={setQuery} />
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
          const shown = searching ? list : list.slice(0, SHOWN[group]);
          const rest = list.length - shown.length;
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
                  {...(x.segs ? { length: t('graph.segCount', { count: x.segs }) } : x.clip?.length_s != null && group !== 'pose' ? { length: t('graph.libLength', { n: Math.round(x.clip.length_s * 10) / 10 }) } : {})}
                  {...(!x.pool && group !== 'pose' ? { onDragStart: (e: DragEvent<HTMLButtonElement>) => drag(e, x) } : {})}
                  onClick={() => onPick(x)}
                  data-lib-item={x.id}
                />
              ))}
              {rest > 0 && <p className={styles.more}>{t(group === 'trigger' ? 'graph.moreTrig' : 'graph.more', { count: rest })}</p>}
            </section>
          );
        })}
        {groups.length === 0 && searching && <p className={styles.more}>{t('graph.noMatch')}</p>}
      </div>
    </aside>
  );
}
