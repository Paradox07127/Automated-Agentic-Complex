import type { DeckBarProps } from './DeckBar';

export const DeckBarDemos: Array<{ name: string; props: DeckBarProps }> = [
  {
    name: 'default',
    props: {
      label: '桌面预览',
      now: (
        <>
          选中<b>伸懒腰</b>
        </>
      ),
      children: <button type="button">桌面预览</button>,
    },
  },
  { name: 'playing', props: { label: '桌面预览', now: '选中', progress: 0.4, children: <button type="button">停止</button> } },
  { name: 'looping', props: { label: '桌面预览', now: '选中', looping: true, children: <button type="button">停止</button> } },
];
