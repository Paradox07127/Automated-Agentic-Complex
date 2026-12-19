import type { StatPanelProps } from './StatPanel';

export const StatPanelDemos: Array<{ name: string; props: StatPanelProps }> = [
  { name: 'plain', props: { title: '这一天', children: <p>坐着 5h 36m</p> } },
  { name: 'note', props: { title: '这一天发生的事', right: <span>按时间，直接取记录，不经模型总结</span>, children: <p>08:51 上桌面，说了早上好</p> } },
];
