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
  { name: 'disabled', props: { label: '裙摆', options: LENGTH, value: 'mid', defaultValue: 'mid', disabled: true } },
  { name: 'compact', props: { label: '裙摆', options: LENGTH, value: 'short', defaultValue: 'long', compact: true } },
  { name: 'number', props: { label: '权重', value: 12, min: 1, max: 100000, step: 1, big: 10, changed: true } },
  { name: 'number-compact', props: { label: '权重', value: 12, min: 1, max: 100000, step: 1, big: 10, compact: true } },
  { name: 'number-disabled', props: { label: '权重', value: 12, min: 1, max: 100000, step: 1, disabled: true, disabledReason: '角色没在运行' } },
];
