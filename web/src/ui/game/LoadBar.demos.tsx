import type { LoadBarProps } from './LoadBar';

export const LoadBarDemos: Array<{ name: string; props: LoadBarProps }> = [
  { name: 'start', props: { fraction: 0, name: '示例乙' } },
  { name: 'half', props: { fraction: 0.56, name: '示例乙' } },
  { name: 'no-name', props: { fraction: 0.85 } },
  { name: 'dark', props: { fraction: 0.56, name: '示例乙', tone: 'dark', thresholds: [0.8] } },
  { name: 'row', props: { fraction: 0.37, variant: 'port', label: '实时负载', ok: true } },
  { name: 'port', props: { fraction: 12 / 40, variant: 'port', label: '截图额度' } },
  { name: 'port-full', props: { fraction: 1, variant: 'port', label: '截图额度' } },
  { name: 'port-dark', props: { fraction: 12 / 40, variant: 'port', label: '截图额度', tone: 'dark', thresholds: [0.75] } },
];
