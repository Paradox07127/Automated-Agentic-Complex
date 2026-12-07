import type { FractionProps } from './Fraction';

export const FractionDemos: Array<{ name: string; props: FractionProps }> = [
  { name: 'default', props: { value: 3, total: 5, label: '步骤' } },
  { name: 'unknown', props: { value: null, total: 5 } },
  { name: 'no-total', props: { value: 12, label: '工具调用' } },
];
