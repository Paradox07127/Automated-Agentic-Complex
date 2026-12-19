import type { ParamRowProps } from './ParamRow';

export const ParamRowDemos: Array<{ name: string; props: ParamRowProps }> = [
  { name: 'locked', props: { name: '长度', value: '一圈 1.6 秒', end: '锁' } },
  { name: 'edit', props: { name: '保持', value: '3 – 5 秒', edit: true } },
];
