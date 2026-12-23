import type { TabsProps } from './Tabs';

export const TabsDemos: Array<{ name: string; props: TabsProps }> = [
  {
    name: 'icons',
    props: {
      label: '设置分组',
      value: 'general',
      tabs: [
        { id: 'general', label: '通用', icon: 'settings' },
        { id: 'char', label: '角色与桌面', icon: 'user' },
        { id: 'video', label: '画面', icon: 'look' },
        { id: 'keys', label: '快捷键', icon: 'keys', mark: '有新的快捷键' },
      ],
    },
  },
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
      variant: 'steps',
      tabs: [
        { id: 'pick', label: '角色', icon: 'user' },
        { id: 'chat', label: '对话', icon: 'g-chat' },
        { id: 'voice', label: '声音', icon: 'voice' },
        { id: 'done', label: '完成', icon: 'check' },
      ],
    },
  },
];
