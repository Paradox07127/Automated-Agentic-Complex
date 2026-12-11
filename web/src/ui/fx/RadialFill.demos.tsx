import type { RadialFillProps } from './RadialFill';

export const RadialFillDemos: Array<{ name: string; props: RadialFillProps }> = [
  { name: 'ring', props: { amount: 0.75, size: 160, thickness: 3 } },
  { name: 'arc-36', props: { amount: 0.1, size: 160, thickness: 6, origin: 'right', tone: 'yellow' } },
  { name: 'disc', props: { amount: 0.4, size: 120, tone: 'ring' } },
];
