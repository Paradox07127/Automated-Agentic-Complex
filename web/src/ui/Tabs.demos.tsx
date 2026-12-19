import type { TabsProps } from './Tabs';

export const TabsDemos: Array<{ name: string; props: TabsProps }> = [
  { name: 'tasks', props: { label: '任务视图', value: 'pending', tabs: [{ id: 'pending', label: '待处理', count: 3 }, { id: 'all', label: '全部任务' }, { id: 'goals', label: '目标' }] } },
  { name: 'no-keys', props: { label: '诊断视图', value: 'timeline', keys: false, tabs: [{ id: 'health', label: '健康' }, { id: 'timeline', label: '时间线', count: 12 }, { id: 'logs', label: '日志' }] } },
  {
    name: 'icons',
    props: {
      label: '设置分组',
      value: 'general',
      keys: false,
      tabs: [
        { id: 'general', label: '通用', icon: 'settings' },
        { id: 'char', label: '角色与桌面', icon: 'user' },
        { id: 'video', label: '画面', icon: 'look' },
        { id: 'keys', label: '快捷键', icon: 'keys', mark: '有新的快捷键' },
      ],
    },
  },
  { name: 'icon', props: { label: '回看页签', value: 'turns', keys: false, tabs: [{ id: 'turns', label: '对话轮次', icon: 'history' }, { id: 'lanes', label: '事件线', icon: 'hub' }, { id: 'logs', label: '日志', icon: 'file' }] } },
  {
    name: 'groups',
    props: {
      label: '诊断页签',
      value: 'overview',
      tabs: [
        { id: 'overview', label: '总览', icon: 'd-overview' },
        { id: 'proc', label: '进程', icon: 'd-proc' },
        { id: 'flow', label: '链路', icon: 'd-flow' },
        { id: 'turns', label: '对话轮次', icon: 'history', gap: true },
        { id: 'logs', label: '日志', icon: 'file' },
      ],
    },
  },
  {
    name: 'steps',
    props: {
      label: '步骤',
      value: 'chat',
      keys: false,
      variant: 'steps',
      tabs: [
        { id: 'pick', label: '角色', icon: 'user', step: 'done' },
        { id: 'chat', label: '对话', icon: 'g-chat', step: 'mark' },
        { id: 'voice', label: '声音', icon: 'voice', step: 'skip' },
        { id: 'done', label: '完成', icon: 'check', step: 'todo' },
      ],
    },
  },
];
