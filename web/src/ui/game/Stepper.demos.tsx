import type { StepperProps } from './Stepper';

const LENGTH = [
  { value: 'short', label: '短' },
  { value: 'mid', label: '中' },
  { value: 'long', label: '长' },
];
const COLORS = ['Black', 'Silver', 'Gold', 'Ash', 'Rose', 'Teal', 'Ink', 'Snow'].map((c) => ({ value: c.toLowerCase(), label: c }));

export const StepperDemos: Array<{ name: string; props: StepperProps }> = [
  { name: 'three', props: { label: '裙摆', options: LENGTH, value: 'short', defaultValue: 'long' } },
  { name: 'menu', props: { label: 'Hair Color', options: COLORS, value: 'silver', defaultValue: 'black' } },
  { name: 'menu-open', props: { label: 'Hair Color', options: COLORS, value: 'silver', defaultValue: 'black', open: true } },
  { name: 'disabled', props: { label: '裙摆', options: LENGTH, value: 'mid', defaultValue: 'mid', disabled: true } },
  { name: 'compact', props: { label: '裙摆', options: LENGTH, value: 'short', defaultValue: 'long', compact: true } },
  { name: 'number', props: { label: '权重', value: 12, min: 1, max: 100000, step: 1, big: 10, changed: true } },
  { name: 'number-compact', props: { label: '保持秒数', value: 1.5, min: 0, max: 600, step: 0.5, big: 2, digits: 1, compact: true } },
  { name: 'number-format', props: { label: '上下文长度', value: 128000, min: 16000, max: 2000000, step: 16000, format: (n) => `${Math.round(n / 1000)}k` } },
  { name: 'number-disabled', props: { label: '费用上限', value: 2.5, min: 0.5, max: 20, step: 0.5, digits: 2, format: (n) => `$${n.toFixed(2)}`, disabled: true, disabledReason: '这个模型没有目录价格' } },
  { name: 'number-solid', props: { label: '最大输出', value: 4096, min: 1024, max: 32768, step: 1024, solid: true } },
];
