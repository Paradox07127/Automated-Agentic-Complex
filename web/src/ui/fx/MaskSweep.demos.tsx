import type { MaskSweepProps } from './MaskSweep';
import styles from './MaskSweep.module.css';

const Card = ({ tone }: { tone: 'plate' | 'line' }) => <div className={tone === 'plate' ? styles.demoPlate : styles.demoLines} />;

export const MaskSweepDemos: Array<{ name: string; props: MaskSweepProps }> = [
  { name: 'sweep-top', props: { children: <Card tone="plate" /> } },
  { name: 'sweep-left', props: { from: 'left', children: <Card tone="plate" /> } },
  { name: 'dissolve', props: { mode: 'dissolve', from: 'bottom', children: <Card tone="line" /> } },
];
