import { Icon } from './Icon';
import type { SecHeadProps } from './SecHead';

export const SecHeadDemos: Array<{ name: string; props: SecHeadProps }> = [
  { name: 'numbered', props: { no: '01', title: '今日简报', right: '09:00–15:30', micro: 'Daily Brief' } },
  { name: 'waiting', props: { title: '待处理', count: 3, tone: 'waiting' } },
  { name: 'running', props: { title: '进行中', count: 2, tone: 'running', micro: 'Running' } },
  { name: 'failed', props: { title: '出错', count: 1, tone: 'failed' } },
  { name: 'info-dev', props: { title: '画质', info: '三项开发者画质参数，点了即时保存。', dev: true, micro: 'Render' } },
  { name: 'lead', props: { title: '收藏', lead: <Icon name="star" size={16} />, count: 4 } },
  { name: 'plain', props: { title: '其他', right: '按时间排序' } },
  { name: 'diag', props: { variant: 'diag', title: '进程', tone: 'ok', right: '4 个 │ 0 个不正常' } },
  { name: 'diag-failed', props: { variant: 'diag', title: '进程', tone: 'failed', right: '4 个 │ 1 个不正常' } },
  { name: 'yellow', props: { hue: 'yellow', title: '画质与性能' } },
  { name: 'count-plain', props: { title: '动作', count: 24, countStyle: 'plain' } },
  { name: 'ink', props: { hue: 'ink', title: '偏好', count: 6 } },
  // The settings mock's 外观 and the character panel's 对话 (white hue turns ink on a light page).
  { name: 'settings', props: { hue: 'yellow', title: '外观' } },
  { name: 'char', props: { title: '对话' } },
  { name: 'panel', props: { variant: 'panel', hue: 'ink', title: '所有角色共用', count: 5 } },
  { name: 'panel-sum', props: { variant: 'panel', hue: 'ink', title: '祀的演出列表', count: '3 项 │ 共 632 s' } },
];
