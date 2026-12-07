import type { InfoTipProps } from './InfoTip';

export const InfoTipDemos: Array<{ name: string; props: InfoTipProps }> = [
  { name: 'closed', props: { children: '只统计后台记下的轮次，手动停止的轮次不计入。' } },
  { name: 'open', props: { defaultOpen: true, children: '只统计后台记下的轮次，手动停止的轮次不计入。' } },
];
