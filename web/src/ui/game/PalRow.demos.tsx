import type { PalRowProps } from './PalRow';

const base = { label: '整理本周提交周报', hint: '任务 · 等你复核', onHover: () => undefined, onPress: () => undefined };

export const PalRowDemos: Array<{ name: string; props: PalRowProps }> = [
  { name: 'selected', props: { ...base, id: 'pal-demo-1', selected: true } },
  { name: 'rest', props: { ...base, id: 'pal-demo-2', label: '周报整理', hint: '对话 · 33 条消息', selected: false } },
  { name: 'disabled', props: { ...base, id: 'pal-demo-3', label: '派一个任务：周报', hint: '个人助理已关闭', selected: false, disabled: true } },
];
