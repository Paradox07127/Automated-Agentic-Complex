import type { NumberFieldProps } from './NumberField';

export const NumberFieldDemos: Array<{ name: string; props: NumberFieldProps }> = [
  { name: 'money', props: { label: '每日费用上限', value: 5, min: 0.01, max: 10000, prefix: '$' } },
  { name: 'unlimited', props: { label: '每日 Token 上限', value: null, min: 1, max: 1e12, step: 100000, int: true, nullable: true } },
  { name: 'unit', props: { label: '免打扰时长', value: 95, min: 1, max: 1440, int: true, unit: '分钟' } },
  { name: 'disabled', props: { label: '单价', value: 3, min: 0, max: 1000, prefix: '$', disabled: true, disabledReason: '后台服务没有运行，这一项暂时只读' } },
];
