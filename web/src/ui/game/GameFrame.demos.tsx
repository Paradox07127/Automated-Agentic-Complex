import type { GameFrameProps } from './GameFrame';

const FILL = <div style={{ height: 120 }} />;

export const GameFrameDemos: Array<{ name: string; props: GameFrameProps }> = [
  { name: 'monitor', props: { title: '精力与心情 │ 行为决策', micro: 'TODAY', foot: 'AIC BEHAVIOR TODAY', children: FILL } },
  { name: 'media', props: { variant: 'media', micro: '02 CONNECT', children: FILL } },
  { name: 'chart', props: { variant: 'chart', title: '帧率', micro: 'FRAME RATE 60 S', children: FILL } },
];
