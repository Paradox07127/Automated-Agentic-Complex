import type { RowProps } from './Row';
import { StatusTag } from './StatusTag';

export const RowDemos: Array<{ name: string; props: RowProps }> = [
  { name: 'task', props: { title: '整理本周提交周报', sub: '角色任务 │ 18 分钟', category: 'mission', right: '3/5' } },
  { name: 'waiting', props: { title: 'Codex 想修改 HostLink.swift', sub: '审批 │ Codex │ 修 HostLink 断线重连', category: 'neutral', attention: true, badge: <StatusTag state="awaiting_approval" label="待处理" />, right: '剩余 23 s' } },
  { name: 'selected', props: { title: '修 HostLink 断线重连', sub: 'Codex │ 12 分钟', category: 'neutral', selected: true, right: '12 分钟' } },
  { name: 'selected-mission', props: { title: '汇总 10 月开销表', sub: '角色任务 │ 6 分钟', category: 'mission', selected: true, right: '2/5' } },
  { name: 'ext', props: { title: '回归与安装验证', sub: 'Claude Code │ 外部', category: 'ext', height: 'compact' } },
  { name: 'compact', props: { title: '偏好：周报按项目分组', category: 'none', height: 'compact', right: '今天 11:02' } },
  { name: 'disabled', props: { title: '生成 Metal 渲染基准报告', sub: '角色任务 │ 已归档', category: 'mission', disabled: true, disabledReason: '已归档的任务不能重新打开' } },
];
