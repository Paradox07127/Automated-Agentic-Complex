import type { GameSegProps } from './GameSeg';

const ON_OFF = [
  { value: 'on', label: '开' },
  { value: 'off', label: '关' },
];
const SPEED = [
  { value: '0.5', label: '0.5×' },
  { value: '1', label: '1×' },
  { value: '2', label: '2×' },
];

export const GameSegDemos: Array<{ name: string; props: GameSegProps }> = [
  { name: 'row', props: { label: '使用电池供电时降低帧率', value: 'on', options: ON_OFF } },
  {
    name: 'row-three',
    props: {
      label: '界面主题',
      value: 'system',
      options: [
        { value: 'system', label: '跟随系统' },
        { value: 'light', label: '浅色' },
        { value: 'dark', label: '深色' },
      ],
    },
  },
  {
    name: 'row-sm',
    props: {
      label: '循环',
      size: 'sm',
      width: 156,
      value: 'all',
      options: [
        { value: 'none', label: '不循环' },
        { value: 'one', label: '单曲' },
        { value: 'all', label: '全部' },
      ],
    },
  },
  { name: 'row-xs', props: { label: '播放方式', size: 'xs', width: 100, value: 'once', options: [{ value: 'once', label: '一次' }, { value: 'loop', label: '循环' }] } },
  { name: 'row-paper', props: { label: '同名时', tone: 'paper', width: 150, value: 'over', options: [{ value: 'over', label: '覆盖' }, { value: 'skip', label: '跳过' }] } },
  { name: 'speed', props: { label: '速度', caption: '速度', micro: 'Speed', size: 'sm', width: 132, value: '1', options: SPEED } },
  { name: 'default-dot', props: { label: '速度', size: 'sm', width: 132, value: '2', defaultValue: '1', options: SPEED } },
  {
    name: 'option-reason',
    props: {
      label: '播放方式',
      value: 'once',
      options: [
        { value: 'once', label: '一次' },
        { value: 'loop', label: '循环', icon: 'refresh', disabled: true, title: '这个版本的角色还不支持循环' },
      ],
    },
  },
  { name: 'locked', props: { label: '站立待机', value: 'on', disabled: true, options: ON_OFF } },
  { name: 'auto', props: { label: '视图', width: 'auto', value: 'canvas', options: [{ value: 'canvas', label: '画布' }, { value: 'list', label: '列表' }] } },
  {
    name: 'page-tabs',
    props: {
      label: '范围',
      value: 'mine',
      'data-page-tabs': '',
      options: [
        { value: 'mine', label: '我的' },
        { value: 'all', label: '全部' },
      ],
    },
  },
];
