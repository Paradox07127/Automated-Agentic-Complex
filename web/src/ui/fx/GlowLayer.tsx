import styles from './GlowLayer.module.css';

export interface GlowLayerProps {
  /** px */
  w: number;
  /** px */
  h: number;
  opacity: number;
  g: string;
}

export function GlowLayer({ w, h, opacity, g }: GlowLayerProps) {
  return (
    <span className={styles.root} style={{ width: w, height: h }} data-stub="GlowLayer">
      <span className={styles.glow} style={{ opacity }} data-g={g} aria-hidden="true" />
    </span>
  );
}
