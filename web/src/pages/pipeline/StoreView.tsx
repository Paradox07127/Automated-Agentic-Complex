import { useTranslation } from 'react-i18next';
import type { MemorySource } from '../../domain';
import { Btn } from '../../ui';
import { GameFrame, GameTable, type GameTableRow } from '../../ui/game';
import { md, SRC, SRC_ORDER, sum } from '../memory/model';
import { None, Panel } from './Detail';
import styles from './Views.module.css';

/** 14 天新增：放大的火花线，今天的点是黄色。 */
function Spark({ pts, since }: { pts: number[]; since: number }) {
  const { t } = useTranslation('pipeline');
  const W = 100;
  const H = 56;
  const mx = Math.max(1, ...pts);
  const y = (v: number) => 4 + (1 - v / mx) * (H - 8);
  const d = pts.map((v, i) => `${i ? 'L' : 'M'}${((i / (pts.length - 1)) * W).toFixed(2)} ${y(v).toFixed(2)}`).join('');
  const today = pts.at(-1) ?? 0;
  return (
    <div className={styles.spark} role="img" aria-label={t('store.sparkLabel', { total: sum(pts), today, max: mx })}>
      <div className={styles.plot}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <path d={`${d}L${W} ${H}L0 ${H}Z`} className={styles.area} />
          <path d={d} className={styles.line} vectorEffect="non-scaling-stroke" />
        </svg>
        <i className={styles.today} style={{ top: `${(y(today) / H) * 100}%` }} aria-hidden="true" />
      </div>
      <span className={`${styles.axis} num`} aria-hidden="true">
        <span>{md(since)}</span>
        <span>{t('store.today')}</span>
      </span>
    </div>
  );
}

export interface StoreViewProps {
  /** Remembered facts per source (candidates are not memory yet). */
  bySource: Readonly<Record<MemorySource, number>>;
  /** Facts recorded per day, oldest first, today last. */
  added: number[];
  since: number;
  selected: string | null;
  onSelect: (id: string) => void;
  onSource: (key: string) => void;
}

/** 记忆库：记忆从哪来（每一类能去记忆页看），14 天里每天写进来多少。 */
export function StoreView({ bySource, added, since, selected, onSelect, onSource }: StoreViewProps) {
  const { t } = useTranslation(['pipeline', 'common']);
  const cols = [
    { key: 'src', label: t('store.col.src'), width: 'minmax(0, 1fr)' },
    { key: 'bar', label: t('store.col.share'), width: 'minmax(100px, 1.3fr)' },
    { key: 'n', label: t('store.col.n'), width: '36px' },
    { key: 'pct', label: '%', width: '44px' },
  ];
  const total = sum(SRC_ORDER.map((s) => bySource[s]));
  const most = Math.max(1, ...SRC_ORDER.map((s) => bySource[s]));
  const rows: GameTableRow[] = SRC_ORDER.map((s) => ({
    id: s,
    cells: {
      src: (
        <span className={styles.src}>
          <b>{SRC[s].short}</b>
          <span>{t(`store.srcDesc.${s}`)}</span>
        </span>
      ),
      bar: (
        <span className={styles.srcbar} aria-hidden="true">
          <i data-src={SRC[s].key} style={{ width: `${(bySource[s] / most) * 100}%` }} />
        </span>
      ),
      n: <b className={`${styles.right} num`}>{bySource[s]}</b>,
      pct: <span className={`${styles.right} ${styles.dimText} num`}>{total ? Math.round((bySource[s] / total) * 100) : 0}%</span>,
    },
    end: (
      <Btn size="sm" variant="ghost" disabled={bySource[s] === 0} disabledReason={t('store.emptySource')} onClick={() => onSource(SRC[s].key)}>
        {t('common:actions.view')}
      </Btn>
    ),
  }));
  return (
    <div className={styles.cols}>
      <Panel title={t('store.bySource')} count={total} micro="BY SOURCE">
        {total > 0 ? <GameTable label={t('store.bySource')} columns={cols} rows={rows} selected={selected} onSelect={onSelect} /> : <None title={t('store.none')} icon="hub" />}
      </Panel>
      <GameFrame variant="chart" title={t('store.added14')} micro="ADDED / 14 DAYS" label={t('store.added14')}>
        <div className={styles.chart}>{sum(added) > 0 ? <Spark pts={added} since={since} /> : <None title={t('store.noneAdded')} icon="hub" />}</div>
      </GameFrame>
    </div>
  );
}
