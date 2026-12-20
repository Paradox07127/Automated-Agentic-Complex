import styles from './CountBadge.module.css';

/** 角标：数字为红块，square 红色方块数字；为 0 时不渲染。 */
export interface CountBadgeProps {
  /** 数量 */
  count: number;
  /** 读屏前缀，例如「等你」 */
  label?: string;
  /** 红块数字 / 红色方块数字（图上的节点、格子），默认 number */
  kind?: 'number' | 'square';
}

export function CountBadge({ count, label, kind = 'number' }: CountBadgeProps) {
  if (count <= 0) return null;
  return (
    <span className={styles.badge} data-stub="CountBadge" data-kind={kind} role="img" aria-label={label ? `${label} ${count}` : String(count)}>
      <span aria-hidden="true">{count > 99 ? '99+' : count}</span>
    </span>
  );
}
