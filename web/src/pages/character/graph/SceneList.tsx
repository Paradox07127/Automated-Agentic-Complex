import { Fragment, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { DarkRow } from '../../../ui/game';
import { clipTitle } from './graph';
import type { EditorCtx } from './GraphInspector';
import { sceneName } from './layout';
import type { Pool } from './pools';
import styles from './Scenes.module.css';

export const SCENES = ['you', 'talk', 'work', 'idle'] as const;

interface SceneListProps {
  c: EditorCtx;
  scenes: Pool[];
  query?: string;
  selected?: string;
  /** Why an occasion cannot be picked; null when it can. */
  why?: (p: Pool) => string | null;
  /** `chain`: the motion the search found the occasion by. */
  onPick: (p: Pool, chain: string | null) => void;
}

/** The occasions under the user's own headings, each with how many motions it has. */
export function SceneList({ c, scenes, query = '', selected, why, onPick }: SceneListProps) {
  const { t } = useTranslation('motions');
  const q = query.trim().toLowerCase();
  const found = useMemo(
    () =>
      scenes.flatMap((pool): { pool: Pool; chain: string | null }[] => {
        if (q === '' || sceneName(pool).toLowerCase().includes(q)) return [{ pool, chain: null }];
        const hit = c.entriesOf(pool).find((e) => clipTitle(c.ix, e.clip).toLowerCase().includes(q));
        return hit ? [{ pool, chain: hit.clip }] : [];
      }),
    [scenes, q, c.over, c.ix],
  );
  if (found.length === 0) return <p className={styles.none}>{t('scene.noMatch')}</p>;
  return SCENES.map((group) => {
    const rows = found.filter((x) => x.pool.scene === group);
    if (rows.length === 0) return null;
    return (
      <Fragment key={group}>
        <h3 className={styles.group}>{t(`scene.group.${group}`)}</h3>
        <div role="group" aria-label={t(`scene.group.${group}`)} className={styles.rows}>
          {rows.map(({ pool, chain }) => {
            const no = why?.(pool) ?? null;
            const n = c.entriesOf(pool).length;
            return (
              <div key={pool.key} data-scene={pool.key} data-off={no !== null || undefined}>
                <DarkRow
                  compact
                  noLead
                  title={<span title={sceneName(pool)}>{sceneName(pool)}</span>}
                  sub={no ?? (chain && clipTitle(c.ix, chain))}
                  selected={pool.key === selected}
                  onPress={no === null ? () => onPick(pool, chain) : undefined}
                  end={
                    <span className={styles.count} role="img" aria-label={t('scene.count', { count: n })}>
                      {c.over.pools[pool.key] && <i title={t('scene.changed')} />}
                      {n}
                    </span>
                  }
                />
              </div>
            );
          })}
        </div>
      </Fragment>
    );
  });
}
