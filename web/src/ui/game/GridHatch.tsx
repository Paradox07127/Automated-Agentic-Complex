import styles from './GridHatch.module.css';

/** The game's grid hatch filling its box in the current colour; the caller sets its place, size and colour. */
export function GridHatch({ className }: { className?: string }) {
  return <span className={className ? `${styles.hatch} ${className}` : styles.hatch} aria-hidden="true" />;
}
