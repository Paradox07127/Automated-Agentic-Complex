import type { RailCellProps } from './RailCell';

export const RailCellDemos: Array<{ name: string; props: RailCellProps }> = [
  { name: 'normal', props: { label: '外观', icon: 'look' } },
  { name: 'current', props: { label: '动作', icon: 'play', current: true } },
  { name: 'mmd', props: { label: 'MMD', icon: 'file' } },
  { name: 'dormant', props: { label: '舞蹈', icon: 'radio', dormant: '已关闭：请在「功能」开启「舞蹈」' } },
];
