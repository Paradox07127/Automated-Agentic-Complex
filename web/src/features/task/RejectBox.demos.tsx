import type { RejectBoxProps } from './RejectBox';

export const RejectBoxDemos: Array<{ name: string; props: RejectBoxProps }> = [
  { name: 'reject', props: { kernelName: 'Codex', onCancel: () => {} } },
  { name: 'continue', props: { mode: 'continue' } },
];
