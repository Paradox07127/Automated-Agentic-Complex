import type { ValueChipProps } from './ValueChip';

export const ValueChipDemos: Array<{ name: string; props: ValueChipProps }> = [
  { name: 'phrase', props: { value: '交给我吧。', note: '接下任务时' } },
  { name: 'open', props: { value: '……嗯，我在。', note: '被点击时', expanded: true } },
  { name: 'value-only', props: { value: '说话简短，先给结论再补细节' } },
  { name: 'long', props: { value: '这么晚还没睡？明天还有早会，周报我已经帮你整理好了，先去休息吧。', note: '深夜', title: '这么晚还没睡？明天还有早会，周报我已经帮你整理好了，先去休息吧。' } },
];
