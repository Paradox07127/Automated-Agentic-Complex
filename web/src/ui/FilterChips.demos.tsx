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
];
