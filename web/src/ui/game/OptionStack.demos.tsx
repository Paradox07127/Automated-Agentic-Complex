import type { OptionStackItem, OptionStackProps } from './OptionStack';

const ITEMS: OptionStackItem[] = [
  { id: 'chat', label: '对话', icon: 'g-chat' },
  { id: 'talk', label: '语音输入', icon: 'mic' },
  { id: 'look', label: '屏幕识读', icon: 'look' },
  { id: 'hide', label: '隐藏', icon: 'eye' },
];
const noop = () => undefined;

export const OptionStackDemos: Array<{ name: string; props: OptionStackProps }> = [
  { name: 'right', props: { items: ITEMS.slice(2), note: '免打扰到 15:30', label: '角色的按钮', onPick: noop } },
  { name: 'left', props: { items: ITEMS.slice(0, 2), side: 'left', onPick: noop } },
  { name: 'single', props: { items: ITEMS, onPick: noop } },
  { name: 'hot', props: { items: ITEMS, hot: 'talk', onPick: noop } },
  { name: 'recording', props: { items: [{ ...ITEMS[1]!, label: '录音中…松开发送', live: true }], onPick: noop } },
  { name: 'off', props: { items: [ITEMS[0]!, { ...ITEMS[1]!, off: '没有麦克风权限，点按前往设置' }, { ...ITEMS[2]!, off: '已关闭' }], onPick: noop, onPickOff: noop } },
  { name: 'compact', props: { items: ITEMS.slice(2), compact: true, onPick: noop } },
  { name: 'compact-left', props: { items: ITEMS.slice(0, 2), side: 'left', compact: true, hot: 'chat', onPick: noop } },
];
