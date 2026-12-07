import type { TimeFieldProps } from './TimeField';

export const TimeFieldDemos: Array<{ name: string; props: TimeFieldProps }> = [
  { name: 'minute', props: { label: '时间', value: 18 * 60 + 30 } },
  { name: 'hour', props: { label: '简报生成时间', value: 9 * 60, precision: 'hour' } },
  { name: 'empty', props: { label: '时间', value: null } },
  { name: 'open', props: { label: '时间', value: 7 * 60 + 30, open: true } },
  { name: 'disabled', props: { label: '简报生成时间', value: 9 * 60, precision: 'hour', disabled: true } },
];
