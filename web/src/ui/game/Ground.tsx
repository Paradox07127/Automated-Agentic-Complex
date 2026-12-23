import styles from './Ground.module.css';

/** 页面底（.bg-*） */
export interface GroundProps {
  tone: 'dark' | 'paper' | 'frost' | 'stage';
}

export function Ground({ tone }: GroundProps) {
  return <div className={styles.ground} data-stub="Ground" data-tone={tone} aria-hidden="true" />;
}
