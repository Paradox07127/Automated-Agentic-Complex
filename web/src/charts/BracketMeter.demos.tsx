import type { BracketMeterProps } from './BracketMeter';

export const BracketMeterDemos: Array<{ name: string; props: BracketMeterProps }> = [
  { name: 'level', props: { value: 0.31, max: 1, marks: [0.2, 0.35, 0.7], label: '精力', readout: '困 0.31', size: 'sm' } },
  { name: 'negative', props: { value: -0.12, max: 1, label: '心情', readout: '−0.12', size: 'sm' } },
  { name: 'diverging', props: { value: -0.1, max: 0.6, center: 0.2, marks: [0], label: '心情', readout: '−0.10', size: 'sm' } },
  { name: 'diverging-up', props: { value: 0.5, max: 0.6, center: 0.2, marks: [0], label: '心情', readout: '+0.50', size: 'sm' } },
  { name: 'mini', props: { value: 5, max: 12, label: '后台调用', size: 'mini' } },
];
