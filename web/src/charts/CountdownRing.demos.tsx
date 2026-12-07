import type { CountdownRingProps } from './CountdownRing';

export const CountdownRingDemos: Array<{ name: string; props: CountdownRingProps }> = [
  { name: 'approval', props: { secondsLeft: 23, windowS: 55 } },
  { name: 'urgent', props: { secondsLeft: 8, windowS: 45, onPaper: true } },
  { name: 'no-window', props: { secondsLeft: 41, windowS: null } },
  { name: 'unlimited', props: { secondsLeft: null, windowS: null, size: 'mini' } },
  { name: 'full', props: { secondsLeft: 55, windowS: 55 } },
  { name: 'expired', props: { secondsLeft: 0, windowS: 55 } },
  { name: 'backoff', props: { secondsLeft: 130, windowS: 300, label: '后重启' } },
  { name: 'mini', props: { secondsLeft: 6, windowS: 50, size: 'mini' } },
];
