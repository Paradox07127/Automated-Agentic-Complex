import { StatusLamp } from './StatusLamp';
import styles from './FormationMark.module.css';

/** 编队标：「当前在用」的标记，有游戏贴图时是蓝方块里的编队图标（icon_charformationmark），没有时是运行中的蓝灯。只画标本身，位置由调用方定。 */
export interface FormationMarkProps {
  /** 读屏名；不给时读屏跳过（旁边的名字已经说了） */
  label?: string;
}

export function FormationMark({ label }: FormationMarkProps) {
  return (
    <span className={styles.mark} data-stub="FormationMark" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : 'true'}>
      <StatusLamp state="running" />
    </span>
  );
}
