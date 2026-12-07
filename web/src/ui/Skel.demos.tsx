import type { SkelProps } from './Skel';

export const SkelDemos: Array<{ name: string; props: SkelProps }> = [
  { name: 'default', props: {} },
  { name: 'cards', props: { shape: 'cards', rows: 2 } },
  { name: 'chart', props: { shape: 'chart' } },
  { name: 'labelled', props: { rows: 2, label: '正在读取步骤…' } },
  { name: 'block', props: { shape: 'block' } },
  { name: 'avatar', props: { shape: 'avatar', rows: 3 } },
  { name: 'list-rows', props: { rows: 3, height: 58 } },
];
