import type { TechTagProps } from './TechTag';

export const TechTagDemos: Array<{ name: string; props: TechTagProps }> = [
  { name: 'lit', props: { state: 'lit', children: '开' } },
  { name: 'off', props: { state: 'off', children: '关' } },
  { name: 'lock', props: { state: 'lock', children: '缺前提' } },
];
