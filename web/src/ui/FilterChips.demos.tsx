import type { FilterChip, FilterChipsProps } from './FilterChips';

const STATES: FilterChip[] = [
  { value: 'all', label: '全部', count: 50 },
  { value: 'running', label: '进行中', count: 3 },
  { value: 'waiting', label: '待处理', count: 5 },
  { value: 'failed', label: '失败', count: 2 },
  { value: 'done', label: '完成', count: 40 },
];

export const FilterChipsDemos: Array<{ name: string; props: FilterChipsProps }> = [
  { name: 'single', props: { label: '按状态筛选', options: STATES, value: ['waiting'] } },
  {
    name: 'multiple',
    props: {
      label: '按来源筛选',
      multiple: true,
      options: [
        { value: 'chat', label: '对话', count: 812 },
        { value: 'task', label: '任务', count: 301 },
        { value: 'watch', label: '观察', count: 171 },
        { value: 'manual', label: '手动添加', count: 0 },
      ],
      value: ['chat', 'task'],
    },
  },
  {
    name: 'modified',
    props: {
      label: '按类别筛选',
      options: [
        { value: 'all', label: '全部', count: 18 },
        { value: 'clothing', label: '服装', count: 6, modified: '已改动' },
        { value: 'hair', label: '发型', count: 4 },
        { value: 'color', label: '配色', count: 5, modified: '已改动' },
        { value: 'other', label: '其他', count: 3 },
      ],
      value: ['clothing'],
    },
  },
];
