import type { PlateProps } from './Plate';

export const PlateDemos: Array<{ name: string; props: PlateProps }> = [
  { name: 'numbered', props: { no: '02', label: '本周提交', children: '本周提交 14 次，周四最多。' } },
  { name: 'bare', props: { children: '没有编号签的板' } },
];
