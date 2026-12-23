import { useTranslation } from 'react-i18next';
import '../i18n';
import { clamp } from '../../../protocol/ui-bridge/values.mts';
import styles from './BracketMeter.module.css';

export interface BracketMeterProps {
  value: number;
  max: number;
  label: string;
  size: 'mini' | 'sm';
  marks?: number[];
  /** 给了就从轨道中点向两边填，范围 center ± max；不给则从左端填，范围 0–max */
  center?: number;
}

const WIDTH = { mini: 48, sm: 80 };

export function BracketMeter({ value, max, label, size, marks = [], center }: BracketMeterProps) {
  const { t } = useTranslation(['charts', 'common']);
  const pos = (v: number) => (center == null ? clamp(v / max, 0, 1) : clamp((v - center) / (2 * max) + 0.5, 0, 1));
  const from = center == null ? 0 : 0.5;
  const to = pos(value);
  return (
    <span
      role="img"
      data-stub="BracketMeter"
      data-level={center != null && value < center ? 'negative' : undefined}
      className={styles.root}
      aria-label={center == null ? `${label} ${value}/${max}` : `${label} ${value}${t('sep.clause')}${t('bracket.baseline', { value: center })}`}
      style={{ ['--w' as string]: `${WIDTH[size]}px` }}
    >
      <span className={styles.bk} aria-hidden="true">
        [
      </span>
      <span className={styles.track} aria-hidden="true">
        <i className={styles.fill} style={{ left: `${Math.min(from, to) * 100}%`, width: `${Math.abs(to - from) * 100}%` }} />
        {center != null && <i className={styles.center} style={{ left: '50%' }} />}
        {marks.map((m) => (
          <i key={m} className={styles.notch} style={{ left: `${pos(m) * 100}%` }} />
        ))}
      </span>
      <span className={styles.bk} aria-hidden="true">
        ]
      </span>
    </span>
  );
}
