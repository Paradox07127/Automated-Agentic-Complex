import { Btn } from '../ui';
import type { Pt, LineChartProps } from './LineChart';

// Fixture day for the chart demos (prototype pages/desktop.js V3D): 2026-10-29.
const at = (h: number, m: number, s = 0) => new Date(2026, 9, 29, h, m, s).getTime();

export const LineChartDemos: Array<{ name: string; props: LineChartProps }> = [
  { name: 'limit', props: { label: '每分钟帧耗时', series: [{ id: 'f', label: '帧耗时', pts: Array.from({ length: 30 }, (_, i) => [at(14, i), 9 + ((i * 7) % 11) / 2] as Pt) }], h: 110, limit: { v: 16.7, label: '预算 16.7 ms' }, fmtY: (v) => (v == null ? '—' : v.toFixed(1)) } },
  {
    name: 'limit-tones',
    props: {
      label: '后台进程内存',
      series: [{ id: 'm', label: '内存', pts: Array.from({ length: 30 }, (_, i) => [at(14, i), 300 + ((i * 37) % 160)] as Pt) }],
      h: 110,
      yMin: 200,
      yMax: 560,
      limit: [
        { v: 420, label: '注意 420 MB', name: '注意线', tone: 'warning' },
        { v: 500, label: '过高 500 MB', name: '过高线', tone: 'danger' },
      ],
      fmtY: (v) => (v == null ? '—' : `${Math.round(v)}`),
    },
  },
  { name: 'empty', props: { label: '空态', empty: '今天还没有数据', series: [], h: 40 } },
  { name: 'empty-action', props: { label: '帧耗时', empty: <>还没有帧记录 <Btn size="sm">开始记录</Btn></>, series: [], h: 40 } },
];
