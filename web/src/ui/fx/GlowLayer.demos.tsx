import type { GlowLayerProps } from './GlowLayer';
import styles from './GlowLayer.module.css';

const Plate = () => <span className={styles.demoPlate} />;

export const GlowLayerDemos: Array<{ name: string; props: GlowLayerProps }> = [
  { name: 'white', props: { w: 160, h: 96, opacity: 0.6, spread: 16, children: <Plate /> } },
  { name: 'yellow', props: { w: 160, h: 96, tone: 'yellow', opacity: 0.35, spread: 16, children: <Plate /> } },
  { name: 'bloom-sprite', props: { w: 78, h: 130, sprite: 'watch/ui-main-menu-btn01-bloom', tone: 'white', opacity: 0.6, children: <Plate /> } },
];
