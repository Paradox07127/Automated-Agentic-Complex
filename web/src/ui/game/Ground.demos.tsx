import type { GroundProps } from './Ground';

// The board's grounds (.bg-dark, .bg-paper, .bg-stage).
export const GroundDemos: Array<{ name: string; props: GroundProps }> = [
  { name: 'dark', props: { tone: 'dark' } },
  { name: 'paper', props: { tone: 'paper' } },
  { name: 'frost', props: { tone: 'frost' } },
  { name: 'stage', props: { tone: 'stage' } },
];
