import type { ReadTickProps, ReadoutPlateProps } from './Readout';

export const ReadTickDemos: Array<{ name: string; props: ReadTickProps }> = [
  { name: 'main', props: { value: '59', unit: 'FPS', label: '帧率' } },
  { name: 'ink', props: { value: '412', unit: 'MB', label: '内存', tone: 'ink' } },
  { name: 'warn', props: { value: '86', unit: '%', label: 'CPU │ 单核占比', tone: 'warn' } },
  { name: 'bad', props: { value: '23.4', unit: 'ms', label: 'P95 帧耗时', tone: 'bad' } },
  { name: 'large', props: { value: '128', label: '近 1 小时轮数', size: 'lg' } },
];

export const ReadoutPlateDemos: Array<{ name: string; props: ReadoutPlateProps }> = [
  {
    name: 'state',
    props: {
      eyebrow: 'STATE CURRENT',
      label: '角色现在的状态',
      cells: [
        { label: '精力', value: '0.80', word: '很好' },
        { label: '心情', value: '+0.20', word: '平稳' },
        { label: '投入', value: '0.45', word: '一般' },
        { label: '在做', word: '坐着' },
        { label: '状态影响行为', word: '开', end: true },
      ],
    },
  },
  {
    name: 'state-compact',
    props: {
      eyebrow: 'STATE CURRENT',
      label: '角色现在的状态',
      compact: true,
      cells: [
        { label: '精力', value: '0.80', word: '很好' },
        { label: '心情', value: '+0.20', word: '平稳' },
        { label: '在做', word: '坐着' },
      ],
    },
  },
  { name: 'two', props: { cells: [{ label: '今天截图', value: '12 / 40' }, { label: '已释放', value: '3' }] } },
];
