import type { HudBriefProps } from './HudBrief';

export const HudBriefDemos: Array<{ name: string; props: HudBriefProps }> = [
  { name: 'guide', props: { heading: '导览', count: '2/3', children: '在这里选择要共享的窗口。' } },
  { name: 'note', props: { heading: '本周预测', children: '较上周增加 167.90 元\n还有 3 笔待核实' } },
];
