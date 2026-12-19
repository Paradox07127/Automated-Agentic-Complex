import type { PillProps } from './Pill';

export const PillDemos: Array<{ name: string; props: PillProps }> = [
  { name: 'tag-review', props: { tone: 'attention', children: '待复核' } },
  { name: 'tag-running', props: { tone: 'info', children: '进行中' } },
  { name: 'tag-danger', props: { tone: 'danger', children: '危险' } },
  { name: 'tag-archived', props: { tone: 'neutral', children: '已归档' } },
  { name: 'value', props: { tone: 'neutral', size: 'lg', children: '管理员' } },
  { name: 'paper', props: { children: '角色任务' } },
  { name: 'mission', props: { tone: 'mission', children: '用户陈述' } },
  { name: 'neutral', props: { tone: 'neutral', children: '看到的' } },
  { name: 'success', props: { tone: 'success', children: '✓ 你确认的' } },
  { name: 'attention', props: { tone: 'attention', children: '待处理' } },
  { name: 'warning', props: { tone: 'attention', title: '内容已更新', children: '▲ 内容已更新 │ 按最新内容改' } },
  { name: 'danger', props: { tone: 'danger', children: '■ 失败' } },
  { name: 'info', props: { tone: 'info', children: '进行中' } },
  { name: 'dashed', props: { tone: 'attention', dashed: true, children: '推断的 │ 确认后才算数' } },
  { name: 'dashed-paper', props: { dashed: true, children: '待确认' } },
  { name: 'accent', props: { tone: 'accent', children: '当前' } },
  { name: 'warn', props: { tone: 'warn', children: '响应慢' } },
  { name: 'made', props: { tone: 'made', children: '角色做的' } },
  { name: 'lg', props: { tone: 'neutral', size: 'lg', children: '只读' } },
  { name: 'lg-warn', props: { tone: 'warn', size: 'lg', children: '令牌快到期' } },
];
