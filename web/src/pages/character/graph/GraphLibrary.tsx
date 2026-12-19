import { useMemo, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Row, SearchField } from '../../../ui';
import { GameSeg } from '../../../ui/game';
import { filterLibrary, type LibraryFilter, type LibraryGroup, type LibraryItem } from './library';
import { stanceWord } from './layout';
import { secText } from './timing';
import styles from './MotionGraph.module.css';

/** A group shows this many until a search narrows it. */
const SHOWN = 30;
export const DRAG_TYPE = 'application/x-motion-clip';

const CATEGORY: Record<LibraryGroup, 'none' | 'neutral' | 'ext' | 'mission'> = { pose: 'none', game: 'neutral', imported: 'ext', generated: 'ext', trigger: 'mission' };

export interface GraphLibraryProps {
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
  const drag = (e: DragEvent<HTMLDivElement>, x: LibraryItem) => {
    e.dataTransfer.setData(DRAG_TYPE, x.id);
    e.dataTransfer.effectAllowed = 'copy';
  };
  return (
    <aside className={styles.lib} aria-label={t('graph.library')}>
      <div className={styles.libHead}>
        <b>{t('graph.library')}</b>
        <span className={styles.count}>{items.length}</span>
      </div>
      <SearchField look="capsule" label={t('graph.search')} placeholder={t('graph.search')} value={query} onChange={setQuery} />
      <GameSeg
        size="compact"
        label={t('graph.filterLabel')}
        value={filter}
        options={(['all', 'pose', 'clip', 'trigger'] as const).map((v) => ({ value: v, label: t(`graph.filter.${v}`) }))}
        onChange={(v) => setFilter(v as LibraryFilter)}
      />
      <div className={styles.libList}>
        {groups.map(({ group, items: list }) => (
          <section key={group} className={styles.libGroup} aria-label={t(`graph.group.${group}`)}>
            <h3 className={styles.libGroupHead}>
              {t(`graph.group.${group}`)}
              <span className={styles.count}>{list.length}</span>
            </h3>
            {list.slice(0, query.trim() ? undefined : SHOWN).map((x) => (
              <div key={x.id} draggable={!x.pool && group !== 'pose'} onDragStart={(e) => drag(e, x)}>
                <Row
                  title={x.name}
                  tip={x.name}
                  category={CATEGORY[group]}
                  height="compact"
                  right={
                    x.clip ? (
                      <span className={styles.libMeta}>
                        {stanceWord(x.clip.stance?.start)}›{stanceWord(x.clip.stance?.end)}
                        {x.clip.length_s != null && group !== 'pose' ? ` ${secText(x.clip.length_s)}` : ''}
                      </span>
                    ) : undefined
                  }
                  onClick={() => onPick(x)}
                  data-lib-item={x.id}
                />
              </div>
            ))}
            {!query.trim() && list.length > SHOWN && <p className={styles.more}>{t('graph.more', { count: list.length - SHOWN })}</p>}
          </section>
        ))}
        {groups.length === 0 && query.trim() !== '' && <p className={styles.more}>{t('graph.noMatch')}</p>}
      </div>
    </aside>
  );
}
