import { useTranslation } from 'react-i18next';
import styles from './Skel.module.css';

export interface SkelProps {
  rows?: number;
  /** 给了才在骨架上方写一行字；读屏名称默认「正在读取」 */
  label?: string;
  shape?: 'rows' | 'cards' | 'chart' | 'block';
  /** rows 每行的高（px），默认 14 的文字行；列表行骨架给行高，行铺满宽 */
  height?: number;
  /** The page's bar says why there is nothing to show: no sweep, not busy. */
  still?: boolean | undefined;
}

export function Skel({ rows = 4, label, shape = 'rows', height, still }: SkelProps) {
  const { t } = useTranslation('ui');
  return (
    <div className={styles.skel} data-still={still || undefined} aria-busy={!still} role={still ? undefined : 'status'} aria-label={still ? undefined : (label ?? t('loading'))} data-stub="Skel" data-shape={shape}>
      {label && !still && <span className={styles.label}>{label}</span>}
      <SkelShapes rows={rows} shape={shape} height={height} />
    </div>
  );
}

/** The skeleton's shapes alone, for a container that already says it is busy (Region). */
export function SkelShapes({ rows = 4, shape = 'rows', height }: Omit<SkelProps, 'label'>) {
  if (shape === 'cards')
    return (
      <span className={styles.cards}>
        {Array.from({ length: rows }, (_, i) => (
          <i key={i} className={styles.card} aria-hidden="true" />
        ))}
      </span>
    );
  if (shape === 'chart') return <i className={styles.chart} aria-hidden="true" />;
  if (shape === 'block') return <i className={styles.block} aria-hidden="true" />;
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <i key={i} className={styles.bar} style={height ? { width: '100%', height } : { width: `${92 - ((i * 17) % 40)}%` }} aria-hidden="true" />
      ))}
    </>
  );
}
