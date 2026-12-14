import type { Box, WatchKeyProps } from './WatchKey';

const KEY: Box = { width: 72, height: 72 };
const noop = () => undefined;

export const WatchKeyDemos: Array<{ name: string; props: WatchKeyProps }> = [
  { name: 'square', props: { box: KEY, icon: 'search', title: '搜索', hotkey: '⌘K', onClick: noop } },
  { name: 'off', props: { box: KEY, icon: 'look', title: '屏幕识读', off: '这台机器上不能识读屏幕', onClick: noop } },
  { name: 'dot', props: { box: KEY, icon: 'file', title: '档案', dot: '3 条待确认', onClick: noop } },
  { name: 'card', props: { box: KEY, icon: 'data', title: '记忆', shift: [6, 6], contour: true, onClick: noop } },
  { name: 'plain', props: { box: KEY, icon: 'clock', title: '任务', frame: false, onClick: noop } },
  { name: 'clip', props: { box: KEY, icon: 'search', title: '搜索', clip: { top: 24, bottom: 120, fade: 12 }, onClick: noop } },
];
