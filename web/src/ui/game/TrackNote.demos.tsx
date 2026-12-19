import type { TrackNoteProps } from './TrackNote';

// The board's desktop tracker (任务追踪).
export const TrackNoteDemos: Array<{ name: string; props: TrackNoteProps }> = [
  { name: 'kit', props: { tag: '祀在做', title: '整理本周提交周报', step: '生成提交统计表', count: '4/5', need: '要你回答一个问题' } },
];
