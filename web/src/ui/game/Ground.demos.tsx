import type { GroundProps } from './Ground';

// The board's four grounds (.bg-dark, .bg-blur, .bg-paper, .bg-stage).
export const GroundDemos: Array<{ name: string; props: GroundProps }> = [
  { name: 'dark', props: { tone: 'dark' } },
  { name: 'blur', props: { tone: 'blur' } },
  { name: 'paper', props: { tone: 'paper' } },
  { name: 'stage', props: { tone: 'stage' } },
];
