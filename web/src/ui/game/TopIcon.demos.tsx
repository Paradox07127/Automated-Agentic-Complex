import type { Box } from './WatchKey';
import type { TopIconProps } from './TopIcon';

const BOX: Box = { width: 52, height: 48 };
const noop = () => undefined;

export const TopIconDemos: Array<{ name: string; props: TopIconProps }> = [
  { name: 'icon-only', props: { box: BOX, icon: 'bell', label: '提醒', onClick: noop } },
  { name: 'dot', props: { box: BOX, icon: 'mail', label: '信箱，1 封未读', dot: true, onClick: noop } },
];
