import type { GameSegProps } from './GameSeg';

export const GameSegDemos: Array<{ name: string; props: GameSegProps }> = [
  {
    name: 'speed',
    props: {
      label: '速度',
      caption: '速度',
      micro: 'Speed',
      value: '1',
      options: [
        { value: '0.5', label: '0.5×' },
        { value: '1', label: '1×' },
        { value: '2', label: '2×' },
      ],
    },
  },
  {
    name: 'mode',
    props: {
      label: '播放方式',
      caption: '播放方式',
      micro: 'Mode',
      value: 'once',
      options: [
        { value: 'once', label: '一次' },
        { value: 'loop', label: '循环' },
      ],
    },
  },
  {
    name: 'default-compact',
    props: {
      label: '速度',
      size: 'compact',
      value: '2',
      defaultValue: '1',
      options: [
        { value: '0.5', label: '0.5×' },
        { value: '1', label: '1×' },
        { value: '2', label: '2×' },
      ],
    },
  },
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
  { name: 'locked', props: { label: '站立待机', value: 'on', disabled: true, options: [{ value: 'on', label: '开' }, { value: 'off', label: '关' }] } },
  {
    name: 'setting',
    props: {
      label: '说话方式',
      variant: 'setting',
      value: 'voice',
      options: [
        { value: 'voice', label: '出声' },
        { value: 'text', label: '只显示文字' },
        { value: 'off', label: '不回答', disabled: true, title: '后台服务未运行' },
      ],
    },
  },
  { name: 'row', props: { label: '使用电池供电时降低帧率', size: 'row', value: 'on', options: [{ value: 'on', label: '开' }, { value: 'off', label: '关' }] } },
  {
    name: 'row-three',
    props: {
      label: '画质总档',
      size: 'row',
      value: 'mid',
      options: [
        { value: 'low', label: '流畅' },
        { value: 'mid', label: '均衡' },
        { value: 'high', label: '高清（默认）' },
      ],
    },
  },
  { name: 'setting-short', props: { label: '主动开口', variant: 'setting', size: 'compact', value: 'on', options: [{ value: 'on', label: '开' }, { value: 'off', label: '关' }] } },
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
