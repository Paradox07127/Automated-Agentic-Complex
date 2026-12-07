import { useTranslation } from 'react-i18next';
import '../i18n';
import { clamp, fraction, usageLevel, usageText } from './scale';
import { ShapeGlyph } from './StateMark';
import styles from './BracketMeter.module.css';

/** 括号计量条：轨道 6 高、每 20% 刻度；<70% 墨、70–90% 黄块 ▲、≥90% 黄块 ✕（≤100% 写「接近上限」，>100% 写「超限」）；预留段斜纹；读数在右。 */
export interface BracketMeterProps {
  /** 当前值 */
  value: number;
  /** 上限 */
  max: number;
  /** 读屏名称，例如「今日截图」 */
  label: string;
  /** 预留量，紧接填充画斜纹 */
  reserved?: number;
  /** 宽 48 / 80 / 120 / 300，默认 md */
  size?: 'mini' | 'sm' | 'md' | 'lg';
  /** 轨道宽（px），给了就不按 size 取宽 */
  width?: number;
  /** usage 按阈值着色；level 是状态量（精力、投入），填主序列色 */
  tone?: 'usage' | 'level';
  /** 凹口或参考刻度（与 value 同单位） */
  marks?: number[];
  /** 右侧读数，默认「value/max」 */
  readout?: string;
  /** 置灰（未授权、未接入） */
  disabled?: boolean;
  /** 置灰原因，写在读数位置 */
  disabledReason?: string;
  /** 发散基线：轨道中点是这个值，范围 center ± max；高于向右填主序列色，低于向左填 s2 灰 */
  center?: number;
}

const WIDTH = { mini: 48, sm: 80, md: 120, lg: 300 } as const;

/** Meter level: usage thresholds, `level` for state quantities, `negative` below zero (s2 grey). */
function meterLevel(value: number, max: number, tone: 'usage' | 'level'): 'ok' | 'high' | 'over' | 'level' | 'negative' {
  if (value < 0) return 'negative';
  return tone === 'level' ? 'level' : usageLevel(value, max);
}

export function BracketMeter({ value, max, label, reserved = 0, size = 'md', width, tone = 'usage', marks = [], readout, disabled, disabledReason, center }: BracketMeterProps) {
  const { t } = useTranslation(['charts', 'common']);
  const div = center != null;
  const lo = div ? center - max : 0;
  const hi = div ? center + max : max;
  const pos = (v: number) => (div ? clamp((v - lo) / (hi - lo), 0, 1) : fraction(v, max));
  const level = div ? (value < center ? 'negative' : 'level') : meterLevel(value, max, tone);
  const fill = div ? 0 : fraction(value, max);
  const mid = div ? pos(center) : 0;
  const at = div ? pos(value) : 0;
  const rsv = clamp(fraction(reserved, max), 0, 1 - fill);
  const shape = disabled ? null : level === 'high' ? 'triangle' : level === 'over' ? 'square' : null;
  const token = level === 'over' ? '--ef-state-failed' : '--ef-state-warning';
  const over = max > 0 && value > max;
  const text = disabled ? (disabledReason ?? t('common:status.notConnected')) : (readout ?? (div ? String(value) : `${value}/${max}`));
  const levelText = level === 'ok' || level === 'high' || level === 'over' ? usageText(value, max) : null;
  const aria = [
    div ? `${label} ${value}` : `${label} ${value}/${max}`,
    div && t('bracket.baseline', { value: center }),
    !!reserved && t('bracket.reserved', { value: reserved }),
    !disabled && levelText,
    disabled && text,
  ]
    .filter(Boolean)
    .join(t('sep.clause'));
  return (
    <span
      role="img"
      data-stub="BracketMeter"
      data-size={size}
      data-tone={tone}
      data-level={level}
      data-reserved={reserved || undefined}
      data-center={center}
      data-marks={marks.join(',') || undefined}
      className={styles.root}
      aria-label={aria}
      aria-disabled={disabled}
      style={{ ['--w' as string]: `${width ?? WIDTH[size]}px` }}
    >
      <span className={styles.bk} aria-hidden="true">
        [
      </span>
      <span className={styles.track} aria-hidden="true">
        {fill > 0 && <i className={styles.fill} style={{ width: `${fill * 100}%` }} />}
        {div && <i className={styles.fill} style={{ left: `${Math.min(mid, at) * 100}%`, width: `${Math.abs(at - mid) * 100}%` }} />}
        {div && <i className={styles.center} style={{ left: `${mid * 100}%` }} />}
        {level === 'negative' && !div && <i className={styles.under} />}
        {rsv > 0 && <i className={styles.reserved} style={{ left: `${fill * 100}%`, width: `${rsv * 100}%` }} />}
        {marks.map((m) => (
          <i key={m} className={styles.notch} style={{ left: `${pos(m) * 100}%` }} />
        ))}
      </span>
      <span className={styles.bk} aria-hidden="true">
        ]
      </span>
      {shape && (
        <span className={styles.shape} data-shape={shape}>
          <ShapeGlyph shape={shape} token={token} size={8} />
        </span>
      )}
      <span className={styles.readout} data-over={over || undefined}>
        {text}
        {levelText && level !== 'ok' && !disabled && size === 'lg' && <span className={styles.levelText}> │ {levelText}</span>}
      </span>
    </span>
  );
}
