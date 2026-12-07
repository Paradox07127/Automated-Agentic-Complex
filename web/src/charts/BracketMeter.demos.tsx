import type { BracketMeterProps } from './BracketMeter';

export const BracketMeterDemos: Array<{ name: string; props: BracketMeterProps }> = [
  { name: 'usage', props: { value: 37, max: 200, reserved: 1, label: '今日截图' } },
  { name: 'high', props: { value: 10, max: 12, label: '主动发言', readout: '10/12 │ 已拦截 3' } },
  { name: 'level', props: { value: 0.31, max: 1, tone: 'level', marks: [0.2, 0.35, 0.7], label: '精力', readout: '困 0.31', size: 'sm' } },
  { name: 'disabled', props: { value: 0, max: 200, label: '今日截图', disabled: true, disabledReason: '截图未授权' } },
  { name: 'zero', props: { value: 0, max: 48, label: '后台调用', size: 'sm' } },
  { name: 'full', props: { value: 200, max: 200, label: '今日截图', size: 'lg' } },
  { name: 'over', props: { value: 231, max: 200, label: '今日截图', size: 'lg', readout: '231/200 │ 超出 31' } },
  { name: 'threshold-70', props: { value: 70, max: 100, label: '额度', size: 'lg', readout: '70 %' } },
  { name: 'negative', props: { value: -0.12, max: 1, tone: 'level', label: '心情', readout: '−0.12', size: 'sm' } },
  { name: 'diverging', props: { value: -0.1, max: 0.6, center: 0.2, marks: [0], label: '心情', readout: '−0.10', size: 'sm' } },
  { name: 'diverging-up', props: { value: 0.5, max: 0.6, center: 0.2, marks: [0], label: '心情', readout: '+0.50', size: 'sm' } },
  { name: 'mini', props: { value: 5, max: 12, label: '后台调用', size: 'mini' } },
];
