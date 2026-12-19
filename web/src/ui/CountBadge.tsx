import styles from './CountBadge.module.css';

/** 角标：数字为红块，count 是列表计数的深色块，纯提醒为橙色菱形红点（带呼吸光），新内容为黄色 NEW 签，square 红色方块数字，ink 是压在黄色选中块上的墨色方块数字；为 0 时不渲染。 */
export interface CountBadgeProps {
  /** 数量 */
  count: number;
  /** 读屏前缀，例如「等你」 */
  label?: string;
  /** 红块数字 / 深色计数块 / 不带数字的红点 / NEW 签 / 红色方块数字（图上的节点、格子）/ 黄块上的墨色方块数字，默认 number */
  kind?: 'number' | 'count' | 'dot' | 'new' | 'square' | 'ink';
}

export function CountBadge({ count, label, kind = 'number' }: CountBadgeProps) {
  if (count <= 0) return null;
  const named = label ? `${label} ${kind === 'new' ? 'NEW' : count}` : undefined;
  if (kind === 'dot') return <span className={styles.dot} data-stub="CountBadge" data-kind={kind} role="img" aria-label={named ?? String(count)} />;
  return (
    <span className={styles.badge} data-stub="CountBadge" data-kind={kind} role="img" aria-label={named ?? (kind === 'new' ? 'NEW' : String(count))}>
      <span aria-hidden="true">{kind === 'new' ? 'NEW' : count > 99 ? '99+' : count}</span>
    </span>
  );
}
