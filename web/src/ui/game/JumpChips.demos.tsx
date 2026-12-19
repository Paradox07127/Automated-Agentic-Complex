import type { JumpChipsProps } from './JumpChips';

const options = ['对话', '反应', '待机', '移动与姿态', '互动', '动作展示'].map((label, i) => ({ value: String(i), label }));

export const JumpChipsDemos: Array<{ name: string; props: JumpChipsProps }> = [
  { name: 'default', props: { label: '跳转到分区', options, value: '0', onPick: () => undefined } },
  { name: 'none', props: { label: '跳转到分区', options, value: null, onPick: () => undefined } },
];
