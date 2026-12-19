import type { MenuItem, MenuProps } from './Menu';

const MANAGE: MenuItem[] = [
  { kind: 'head', label: '这个任务' },
  { kind: 'item', label: '重命名', hint: 'F2' },
  { kind: 'item', label: '置顶', checked: true },
  { kind: 'item', label: '归档', disabled: true, reason: '还在进行中，先停止任务' },
  { kind: 'sep' },
  { kind: 'item', label: '删除…', danger: true, hint: '⌘⌫' },
];

export const MenuDemos: Array<{ name: string; props: MenuProps }> = [
  { name: 'closed', props: { label: '管理', items: MANAGE } },
  { name: 'open', props: { label: '管理', open: true, items: MANAGE } },
  { name: 'narrowed', props: { label: '排序', narrowed: true, open: true, items: [{ kind: 'item', label: '按时间', radio: true, checked: false }, { kind: 'item', label: '按名称', radio: true, checked: true }] } },
  { name: 'icon', props: { label: '更多操作', icon: 'more', align: 'right', open: true, items: [{ kind: 'item', label: '复制路径' }, { kind: 'item', label: '在 Finder 中显示' }] } },
  {
    name: 'item-icons',
    props: {
      label: '页面',
      open: true,
      items: [
        { kind: 'item', label: '对话', icon: 'send', hint: '⌘2' },
        { kind: 'item', label: '设置', icon: 'settings', hint: '⌘,' },
        { kind: 'sep' },
        { kind: 'item', label: '诊断', icon: 'd-overview' },
      ],
    },
  },
  {
    name: 'page-list',
    props: {
      label: '任务',
      look: 'bar',
      labelIcon: 'clock',
      open: true,
      items: [
        { kind: 'item', label: '搜索全部', icon: 'search', desc: '页面、设置和操作都能在这里搜到', hint: '⌘K' },
        { kind: 'sep' },
        { kind: 'item', label: '对话', icon: 'send', desc: '和角色聊天，回看之前的对话' },
        { kind: 'item', label: '任务', icon: 'clock', desc: '派发的任务：待处理、进行中、定时', current: true },
        { kind: 'item', label: '每日简报', icon: 'sun', desc: '这一天角色做了什么、发生了什么', off: '已关闭：请在「功能」开启「每日简报」' },
      ],
    },
  },
  { name: 'off', props: { label: '页面', open: true, items: [
    { kind: 'item', label: '每日简报', icon: 'sun', hint: '⌘1', off: '已关闭：设置里关着「每日简报」' },
    { kind: 'item', label: '对话', icon: 'send', hint: '⌘2' },
  ] } },
];
