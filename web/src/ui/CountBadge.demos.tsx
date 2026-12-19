import type { CountBadgeProps } from './CountBadge';

export const CountBadgeDemos: Array<{ name: string; props: CountBadgeProps }> = [
  { name: 'default', props: { count: 3, label: '待处理' } },
  { name: 'wide', props: { count: 128, label: '未读' } },
  { name: 'numb', props: { count: 12, label: '未读' } },
  { name: 'count', props: { count: 20, label: '条', kind: 'count' } },
  { name: 'dot', props: { count: 1, label: '有更新', kind: 'dot' } },
  { name: 'new', props: { count: 1, label: '新版本', kind: 'new' } },
  { name: 'square', props: { count: 4, label: '出错', kind: 'square' } },
  { name: 'ink', props: { count: 2, label: '待确认', kind: 'ink' } },
];
