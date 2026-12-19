import type { ClockTagProps } from './ClockTag';

export const ClockTagDemos: Array<{ name: string; props: ClockTagProps }> = [
  { name: 'short', props: { children: '0:23', label: '还剩 0:23' } },
  { name: 'long', props: { children: '12:05' } },
];
