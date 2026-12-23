import { KitGlyph } from './KitGlyph';
import styles from './FormationMark.module.css';

/** 编队标 */
export interface FormationMarkProps {
  /** 读屏名；不给时读屏跳过（旁边的名字已经说了） */
  label?: string;
}

export function FormationMark({ label }: FormationMarkProps) {
  return (
    <span className={styles.mark} data-stub="FormationMark" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : 'true'}>
      <KitGlyph name="icon_charformationmark" size={14} />
    </span>
  );
}
