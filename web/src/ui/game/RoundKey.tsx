import { Icon } from '../Icon';
import styles from './RoundKey.module.css';

/** 圆键：深底白圈里的返回或关闭键，放在文档流里；悬停放大，按下沉到影子上。有游戏贴图时返回键和关闭键都用贴图。 */
export interface RoundKeyProps {
  /** 返回或关闭 */
  kind: 'back' | 'close';
  /** 读屏名称和悬停提示 */
  label: string;
  onClick: () => void;
  /** 直径，默认 40 */
  size?: 40 | 32;
}

// The back glyph is the whole face (a disc with the arrow cut out); the ✕ sits on a face the CSS draws.
const GLYPH = { back: { 40: 32, 32: 24 }, close: { 40: 16, 32: 14 } } as const;

export function RoundKey({ kind, label, onClick, size = 40 }: RoundKeyProps) {
  return (
    <button type="button" className={styles.key} data-kind={kind} data-size={size} aria-label={label} title={label} onClick={onClick} data-stub="RoundKey">
      <Icon name={kind} size={GLYPH[kind][size]} />
    </button>
  );
}
