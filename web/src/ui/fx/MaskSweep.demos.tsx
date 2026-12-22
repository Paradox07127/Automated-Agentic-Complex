import type { MaskSweepProps } from './MaskSweep';
import styles from './MaskSweep.module.css';

const Card = () => <div className={styles.demoPlate} />;

export const MaskSweepDemos: Array<{ name: string; props: MaskSweepProps }> = [
  { name: 'sweep-left', props: { children: <Card /> } },
];
