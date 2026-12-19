import type { ChatLineProps } from './ChatLine';

// The board's chat lines: the user's on the right, hers with her head.
export const ChatLineDemos: Array<{ name: string; props: ChatLineProps }> = [
  { name: 'me', props: { kind: 'me', children: '按项目分组，不要按日期。' } },
  { name: 'her', props: { kind: 'her', children: '周报里有一处要你决定，我放在任务页了。' } },
];
