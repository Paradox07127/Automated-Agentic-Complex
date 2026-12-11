import type { Box } from './WatchKey';
import type { TopIconProps } from './TopIcon';

const BOX: Box = { width: 52, height: 48 };
const noop = () => undefined;

export const TopIconDemos: Array<{ name: string; props: TopIconProps }> = [
  { name: 'named', props: { box: BOX, icon: 'settings', label: '设置', named: true, onClick: noop } },
  { name: 'icon-only', props: { box: BOX, icon: 'bell', label: '提醒', onClick: noop } },
];
