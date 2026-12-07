import type { PaperProps } from './Paper';

export const PaperDemos: Array<{ name: string; props: PaperProps }> = [
  { name: 'review', props: { label: '待复核', children: '整理本周提交周报 v2 │ 待复核' } },
  { name: 'approval', props: { priority: 1, label: '待批准', children: 'Codex 想修改 HostLink.swift' } },
  { name: 'plain', props: { children: '只给决策：审批、复核、待确认。' } },
];
