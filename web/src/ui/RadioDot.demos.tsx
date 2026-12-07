import type { RadioDotProps } from './RadioDot';

export const RadioDotDemos: Array<{ name: string; props: RadioDotProps }> = [
  { name: 'on', props: { checked: true, label: '任务完成：出声', onSelect: () => {} } },
  { name: 'off', props: { checked: false, label: '任务完成：只出卡', onSelect: () => {} } },
  { name: 'sm', props: { checked: true, label: 'Codex', size: 'sm' } },
  { name: 'disabled', props: { checked: false, label: '提醒：不提示', disabled: true, onSelect: () => {} } },
];
