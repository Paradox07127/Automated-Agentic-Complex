import type { RowProps } from './Row';
import { Icon } from './Icon';
import { StatusTag } from './StatusTag';

export const RowDemos: Array<{ name: string; props: RowProps }> = [
  { name: 'task', props: { title: '整理本周提交周报', sub: '角色任务 │ 18 分钟', category: 'mission', right: '3/5' } },
  { name: 'waiting', props: { title: 'Codex 想修改 HostLink.swift', sub: '审批 │ Codex │ 修 HostLink 断线重连', category: 'neutral', attention: true, badge: <StatusTag state="awaiting_approval" label="待处理" />, right: '剩余 23 s' } },
  { name: 'selected', props: { title: '修 HostLink 断线重连', sub: 'Codex │ 12 分钟', category: 'neutral', selected: true, right: '12 分钟' } },
  { name: 'selected-mission', props: { title: '汇总 10 月开销表', sub: '角色任务 │ 6 分钟', category: 'mission', selected: true, right: '2/5' } },
  { name: 'ext', props: { title: '回归与安装验证', sub: 'Claude Code │ 外部', category: 'ext', height: 'compact' } },
  { name: 'compact', props: { title: '偏好：周报按项目分组', category: 'none', height: 'compact', right: '今天 11:02' } },
  { name: 'yours', props: { icon: <Icon name="file" size={32} />, title: '整理本周提交周报', sub: '待复核 │ 10 分', category: 'yours', selected: true, track: '追踪中' } },
  { name: 'doing', props: { icon: <Icon name="file" size={32} />, title: '汇总 10 月开销表', sub: '进行中 │ 6 分', category: 'doing', track: '追踪中' } },
  { name: 'doing-selected', props: { title: '汇总 10 月开销表', sub: '进行中 │ 6 分', category: 'doing', selected: true, track: '追踪中' } },
  { name: 'timed', props: { title: '每天 09:00 早安简报', sub: '定时 │ 明天 09:00', category: 'timed', right: '每天' } },
  { name: 'imported', props: { title: '自己导入的挥手动作', sub: '导入 │ 昨天', category: 'imported', right: '本机' } },
  { name: 'imported-selected', props: { title: '自己导入的挥手动作', sub: '导入 │ 昨天', category: 'imported', selected: true, right: '本机' } },
  { name: 'disabled', props: { title: '生成 Metal 渲染基准报告', sub: '角色任务 │ 已归档', category: 'mission', disabled: true, disabledReason: '已归档的任务不能重新打开' } },
];
