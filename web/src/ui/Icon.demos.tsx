import type { IconProps } from './Icon';

export const IconDemos: Array<{ name: string; props: IconProps }> = [
  { name: 'default', props: { name: 'check' } },
  { name: 'labelled', props: { name: 'warn', size: 20, label: '警告' } },
  { name: 'large', props: { name: 'kernel', size: 32, label: '角色 AI 引擎' } },
  { name: 'diag-tab', props: { name: 'd-flow', size: 24, label: '管道' } },
  { name: 'star', props: { name: 'star', size: 20, label: '收藏' } },
  { name: 'lock', props: { name: 'lock', size: 20, label: '未开启' } },
  { name: 'back', props: { name: 'back', size: 32, label: '返回' } },
  { name: 'undo', props: { name: 'undo', size: 24, label: '撤销' } },
  { name: 'redo', props: { name: 'redo', size: 24, label: '重做' } },
];
