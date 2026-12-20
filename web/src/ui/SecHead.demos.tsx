import type { SecHeadProps } from './SecHead';

export const SecHeadDemos: Array<{ name: string; props: SecHeadProps }> = [
  { name: 'numbered', props: { no: '01', title: '今日简报', right: '09:00–15:30', micro: 'Daily Brief' } },
  { name: 'plain', props: { title: '其他', right: '按时间排序' } },
  { name: 'yellow', props: { hue: 'yellow', title: '画质与性能' } },
  { name: 'ink', props: { hue: 'ink', title: '偏好', count: 6 } },
  // The settings mock's 外观 and the character panel's 对话 (white hue turns ink on a light page).
  { name: 'settings', props: { hue: 'yellow', title: '外观' } },
  { name: 'char', props: { title: '对话' } },
  { name: 'panel', props: { variant: 'panel', hue: 'ink', title: '所有角色共用', count: 5 } },
  { name: 'panel-sum', props: { variant: 'panel', hue: 'ink', title: '祀的演出列表', count: '3 项 │ 共 632 s' } },
];
