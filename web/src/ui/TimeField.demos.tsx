import type { TimeFieldProps } from './TimeField';

export const TimeFieldDemos: Array<{ name: string; props: TimeFieldProps }> = [
  { name: 'minute', props: { label: '时间', value: 18 * 60 + 30 } },
  { name: 'empty', props: { label: '时间', value: null } },
];
