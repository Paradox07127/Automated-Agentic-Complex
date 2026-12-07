import type { RailCellProps } from './RailCell';

export const RailCellDemos: Array<{ name: string; props: RailCellProps }> = [
  { name: 'normal', props: { label: '外观', icon: 'look', micro: 'Look' } },
  { name: 'current', props: { label: '动作', icon: 'play', micro: 'Mot', current: true } },
  { name: 'mmd', props: { label: 'MMD', icon: 'file', micro: 'Mmd' } },
];
