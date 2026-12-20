import type { VisualStateKey } from '../../domain/states';
import { stateVisual } from '../../domain/status';
import { StateGlyph } from './StateGlyph';
import styles from './StatusLamp.module.css';

/** 游戏方灯（工厂 state_* 灯）配状态词：14 px 色块加深框，形状随状态——成功实心绿、在跑蓝灯带圆环、待处理黄灯闪带菱形、注意黄灯带 ▲、失败红灯带 ×、空闲空心灰、已停空心灰带横杠。sm 是行内的 8 px 小标，形状取 status.ts 的 shape：✓ 成功、■ 失败、▲ 注意、◆ 待处理、○ 在跑、• 空闲、□ 已停。状态词和形状取 domain/status.ts。用在页面的行里；桌面上她头顶的小圆标是 StatusMark。 */
export interface StatusLampProps {
  /** 状态（domain/status.ts 的键） */
  state: VisualStateKey;
  /** 改写状态词（「运行中」「没有响应」）；不给用 status.ts 的词 */
  label?: string;
  /** 放在深色名牌块上：状态词一律用深色主题的颜色 */
  onDark?: boolean;
  /** md：14 px 方灯；sm：行内 8 px 小标配 12 px 字（设置行、列表行、读数旁） */
  size?: 'md' | 'sm';
  /** 长状态词（失败原因）换行写完，不截断；灯对齐第一行 */
  wrap?: boolean;
}

export function StatusLamp({ state, label, onDark, size = 'md', wrap }: StatusLampProps) {
  const v = stateVisual(state);
  return (
    <span className={styles.lamp} data-stub="StatusLamp" data-tone={v.tone} data-shape={v.shape} data-size={size} data-on-dark={onDark || undefined} data-wrap={wrap || undefined}>
      <i className={styles.light} aria-hidden="true">
        {size === 'sm' && <StateGlyph shape={v.shape} size={8} />}
      </i>
      <span className={styles.word}>{label ?? v.label}</span>
    </span>
  );
}
