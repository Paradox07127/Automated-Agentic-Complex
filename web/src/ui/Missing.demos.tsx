import type { MissingProps } from './Missing';

export const MissingDemos: Array<{ name: string; props: MissingProps }> = [
  { name: 'unsupported', props: { why: 'unsupported' } },
  { name: 'failed', props: { why: 'failed', reason: '后台拒绝访问' } },
  { name: 'na', props: { why: 'na', reason: '不需要' } },
];
