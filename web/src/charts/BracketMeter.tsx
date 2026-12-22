import { useTranslation } from 'react-i18next';
import '../i18n';
import { fraction } from './scale';
import { clamp } from '../../../protocol/ui-bridge/values.mts';
import styles from './BracketMeter.module.css';

/** 括号计量条：轨道 6 高、每 20% 刻度；状态量填主序列色，负值填 s2 灰；读数在右。 */
export interface BracketMeterProps {
  /** 当前值 */
  value: number;
  /** 上限 */
  max: number;
  /** 读屏名称，例如「今日截图」 */
  label: string;
  /** 宽 48 / 80 */
  size: 'mini' | 'sm';
  /** 凹口或参考刻度（与 value 同单位） */
  marks?: number[];
  /** 右侧读数 */
  readout?: string;
  /** 发散基线：轨道中点是这个值，范围 center ± max；高于向右填主序列色，低于向左填 s2 灰 */
  center?: number;
}

const WIDTH = { mini: 48, sm: 80 } as const;

export function BracketMeter({ value, max, label, size, marks = [], readout, center }: BracketMeterProps) {
  const { t } = useTranslation(['charts', 'common']);
  const div = center != null;
  const lo = div ? center - max : 0;
  const hi = div ? center + max : max;
  const pos = (v: number) => (div ? clamp((v - lo) / (hi - lo), 0, 1) : fraction(v, max));
  const level = div ? (value < center ? 'negative' : 'level') : value < 0 ? 'negative' : 'level';
  const fill = div ? 0 : fraction(value, max);
  const mid = div ? pos(center) : 0;
  const at = div ? pos(value) : 0;
  const aria = [div ? `${label} ${value}` : `${label} ${value}/${max}`, div && t('bracket.baseline', { value: center })]
    .filter(Boolean)
    .join(t('sep.clause'));
  return (
    <span
      role="img"
      data-stub="BracketMeter"
      data-size={size}
      data-level={level}
      data-center={center}
      data-marks={marks.join(',') || undefined}
      className={styles.root}
      aria-label={aria}
      style={{ ['--w' as string]: `${WIDTH[size]}px` }}
    >
      <span className={styles.bk} aria-hidden="true">
        [
      </span>
      <span className={styles.track} aria-hidden="true">
        {fill > 0 && <i className={styles.fill} style={{ width: `${fill * 100}%` }} />}
        {div && <i className={styles.fill} style={{ left: `${Math.min(mid, at) * 100}%`, width: `${Math.abs(at - mid) * 100}%` }} />}
        {div && <i className={styles.center} style={{ left: `${mid * 100}%` }} />}
        {level === 'negative' && !div && <i className={styles.under} />}
        {marks.map((m) => (
          <i key={m} className={styles.notch} style={{ left: `${pos(m) * 100}%` }} />
        ))}
      </span>
      <span className={styles.bk} aria-hidden="true">
        ]
      </span>
      <span className={styles.readout}>{readout}</span>
    </span>
  );
}
