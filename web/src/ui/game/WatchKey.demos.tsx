import { PowerMark } from './PowerState';
import type { Box, WatchKeyProps } from './WatchKey';

const KEY: Box = { width: 72, height: 72 };
const noop = () => undefined;

export const WatchKeyDemos: Array<{ name: string; props: WatchKeyProps }> = [
  { name: 'square', props: { box: KEY, icon: 'search', title: '搜索', hotkey: '⌘K', onClick: noop } },
  { name: 'toggle-off', props: { box: KEY, icon: 'moonz', title: '免打扰', pressed: false, onClick: noop } },
  { name: 'toggle-on', props: { box: KEY, icon: 'moonz', title: '免打扰', sub: '到 15:30', pressed: true, onClick: noop } },
  { name: 'sub', props: { box: KEY, icon: 'bolt', title: '快速输入', sub: '⌃⌥Space', onClick: noop } },
  { name: 'off', props: { box: KEY, icon: 'look', title: '屏幕识读', off: '这台机器上不能识读屏幕', onClick: noop } },
  { name: 'mark', props: { box: KEY, icon: 'clock', title: '任务', mark: <PowerMark state="off" compact />, onClick: noop } },
  { name: 'dot', props: { box: KEY, icon: 'file', title: '档案', dot: '3 条待确认', onClick: noop } },
  { name: 'clip', props: { box: KEY, icon: 'search', title: '搜索', clip: { top: 24, bottom: 120, fade: 12 }, onClick: noop } },
  { name: 'compact', props: { box: { width: 72, height: 58 }, compact: true, icon: 'send', title: '快速输入', sub: '⌃Space', onClick: noop } },
  { name: 'compact-on', props: { box: { width: 72, height: 58 }, compact: true, icon: 'moonz', title: '免打扰', sub: '到 15:30', pressed: true, onClick: noop } },
];
