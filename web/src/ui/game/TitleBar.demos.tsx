import { WhiteCapsule } from './WhiteCapsule';
import type { TitleBarProps } from './TitleBar';

export const TitleBarDemos: Array<{ name: string; props: TitleBarProps }> = [
  { name: 'plain', props: { title: '外观', micro: 'Outfits' } },
  { name: 'count-changed', props: { title: '衣服', micro: 'Clothing / 01', count: 3, changed: 2 } },
  { name: 'fraction-note', props: { title: '说话', micro: 'Sec / Talk', count: 2, total: 5, note: '开口说话时随机抽一个' } },
  { name: 'count-accent', props: { title: '舞曲库', micro: 'MMD Library / Shared', count: 6, countAccent: true } },
  {
    name: 'actions',
    props: {
      title: '说话',
      micro: 'Sec / Talk',
      count: 3,
      actions: <WhiteCapsule label="恢复默认" icon="refresh" />,
    },
  },
];
