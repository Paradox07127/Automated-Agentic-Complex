import type { RadioPillProps } from './RadioPill';

const noop = () => undefined;

export const RadioPillDemos: Array<{ name: string; props: RadioPillProps }> = [
  { name: 'on', props: { label: '包含', checked: true, onSelect: noop } },
  { name: 'off', props: { label: '单列一节，放在最后', checked: false, onSelect: noop } },
  { name: 'disabled', props: { label: '不包含', checked: false, disabled: true, onSelect: noop } },
];
