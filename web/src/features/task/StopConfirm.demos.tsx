import type { StopConfirmProps } from './StopConfirm';

export const StopConfirmDemos: Array<{ name: string; props: StopConfirmProps }> = [
  { name: 'single', props: { open: true, target: '汇总 10 月开销表' } },
  { name: 'many', props: { open: true, target: 2 } },
];
