import { GameSeg } from './GameSeg';
import { WhiteCapsule } from './WhiteCapsule';
import { YellowKey } from './YellowKey';
import type { ActionBarProps } from './ActionBar';

const SPEED = [
  { value: '0.5', label: '0.5×' },
  { value: '1', label: '1×' },
  { value: '2', label: '2×' },
];

export const ActionBarDemos: Array<{ name: string; props: ActionBarProps }> = [
  {
    name: 'play',
    props: {
      label: '播放',
      micro: 'Play',
      progress: 0.42,
      left: (
        <>
          <YellowKey label="桌面预览" micro="Desktop" />
          <GameSeg label="速度" caption="速度" micro="Speed" value="1" options={SPEED} />
        </>
      ),
      right: (
        <>
          <WhiteCapsule label="撤销" icon="refresh" />
          <YellowKey label="保存" icon="check" micro="Commit" />
        </>
      ),
    },
  },
  {
    name: 'looping',
    props: { label: '播放', micro: 'Play', looping: true, left: <YellowKey label="停止" icon="stop" micro="Desktop" tone="white" />, right: <WhiteCapsule label="撤销" icon="refresh" /> },
  },
  { name: 'left-only', props: { label: '拍照', micro: 'Photo', left: <WhiteCapsule label="存一张" icon="eye" /> } },
];
