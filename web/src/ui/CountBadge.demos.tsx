import type { CountBadgeProps } from './CountBadge';

export const CountBadgeDemos: Array<{ name: string; props: CountBadgeProps }> = [
  { name: 'default', props: { count: 3, label: '待处理' } },
  { name: 'wide', props: { count: 128, label: '未读' } },
  { name: 'numb', props: { count: 12, label: '未读' } },
  { name: 'square', props: { count: 4, label: '出错', kind: 'square' } },
];
