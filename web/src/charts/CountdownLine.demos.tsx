import type { CountdownLineProps } from './CountdownLine';

export const CountdownLineDemos: Array<{ name: string; props: CountdownLineProps }> = [
  { name: 'default', props: { secondsLeft: 23, windowS: 55 } },
  { name: 'urgent', props: { secondsLeft: 6, windowS: 50 } },
  { name: 'full', props: { secondsLeft: 55, windowS: 55 } },
  { name: 'expired', props: { secondsLeft: 0, windowS: 55 } },
];
