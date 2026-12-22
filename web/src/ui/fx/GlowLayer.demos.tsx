import type { GlowLayerProps } from './GlowLayer';
import styles from './GlowLayer.module.css';

const Plate = () => <span className={styles.demoPlate} />;

export const GlowLayerDemos: Array<{ name: string; props: GlowLayerProps }> = [
  { name: 'white', props: { w: 160, h: 96, opacity: 0.6, children: <Plate /> } },
];
