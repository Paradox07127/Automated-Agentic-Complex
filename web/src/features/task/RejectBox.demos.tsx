import type { RejectBoxProps } from './RejectBox';

export const RejectBoxDemos: Array<{ name: string; props: RejectBoxProps }> = [
  { name: 'reject', props: { kernelName: 'Codex', onCancel: () => {} } },
  { name: 'filled', props: { kernelName: 'Codex', initialNote: '统计表加一列「涉及文件数」', onCancel: () => {} } },
  { name: 'continue', props: { mode: 'continue' } },
];
