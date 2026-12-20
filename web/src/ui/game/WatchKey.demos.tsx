import type { Box, WatchKeyProps } from './WatchKey';

const KEY: Box = { width: 72, height: 72 };
const noop = () => undefined;
/** A square key's plate shows to its left. */
const SHIFT = [-2.5, 0.25] as const;

export const WatchKeyDemos: Array<{ name: string; props: WatchKeyProps }> = [
  { name: 'square', props: { box: KEY, shift: SHIFT, icon: 'search', title: '搜索', hotkey: '⌘K', onClick: noop } },
  { name: 'off', props: { box: KEY, shift: SHIFT, icon: 'look', title: '屏幕识读', off: '这台机器上不能识读屏幕', onClick: noop } },
  { name: 'dot', props: { box: KEY, shift: SHIFT, icon: 'file', title: '档案', dot: '3 条待确认', onClick: noop } },
  { name: 'card', props: { box: KEY, icon: 'data', title: '记忆', shift: [6, 6], contour: true, onClick: noop } },
  { name: 'clip', props: { box: KEY, shift: SHIFT, icon: 'search', title: '搜索', clip: { top: 24, bottom: 120, fade: 12 }, onClick: noop } },
];
