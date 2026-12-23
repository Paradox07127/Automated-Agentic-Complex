import type { BracketMeterProps } from './BracketMeter';

export const BracketMeterDemos: Array<{ name: string; props: BracketMeterProps }> = [
  { name: 'level', props: { value: 0.31, max: 1, marks: [0.35], label: '精力', size: 'sm' } },
  { name: 'diverging', props: { value: -0.1, max: 0.6, center: 0.2, label: '心情', size: 'sm' } },
  { name: 'diverging-up', props: { value: 0.5, max: 0.6, center: 0.2, label: '心情', size: 'mini' } },
];
