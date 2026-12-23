import styles from './Fraction.module.css';

export interface FractionProps {
  value: number;
  total: number;
  label?: string;
}

export function Fraction({ value, total, label }: FractionProps) {
  return (
    <span className={styles.frac} data-stub="Fraction" role="img" aria-label={`${label ? `${label} ` : ''}${value} / ${total}`}>
      {value}
      <small className={styles.den}>/{total}</small>
    </span>
  );
}
