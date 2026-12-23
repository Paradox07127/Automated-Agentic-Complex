import styles from './CountBadge.module.css';

export interface CountBadgeProps {
  count: number;
  label?: string;
  kind?: 'number' | 'square';
}

export const capCount = (n: number) => (n > 99 ? '99+' : n);

export function CountBadge({ count, label, kind = 'number' }: CountBadgeProps) {
  if (count <= 0) return null;
  return (
    <span className={styles.badge} data-stub="CountBadge" data-kind={kind} role="img" aria-label={label ? `${label} ${count}` : String(count)}>
      <span aria-hidden="true">{capCount(count)}</span>
    </span>
  );
}
