import type { OptionRowProps } from './OptionRow';

export const OptionRowDemos: Array<{ name: string; props: OptionRowProps }> = [
  { name: 'default', props: { label: '包含' } },
  { name: 'icon', props: { label: '有用', icon: 'check', kbd: '1' } },
  { name: 'selected', props: { label: '单列一节', selected: true } },
  { name: 'desk', props: { label: '别打扰', size: 'desk', kbd: '2' } },
  { name: 'desk-selected', props: { label: '附上当前窗口', selected: true, size: 'desk' } },
];
