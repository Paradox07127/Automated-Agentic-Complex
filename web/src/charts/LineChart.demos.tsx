import { at, DAY0, ENERGY, MOOD, NOW } from './v3demo';
import { Btn } from '../ui/Btn';
import type { Pt, LineSeries, LineChartProps } from './LineChart';

const fmt1 = (v: number | null) => (v == null ? '—' : (Math.abs(v) < 0.05 ? 0 : v).toFixed(1));
const pair: LineSeries[] = [
  { id: 'e', label: '精力', pts: ENERGY },
  { id: 'm', label: '心情', pts: MOOD },
];

export const LineChartDemos: Array<{ name: string; props: LineChartProps }> = [
  { name: 'mono', props: { label: '精力和心情 24 小时', series: pair, t0: DAY0, t1: NOW, yMin: -0.5, yMax: 1, h: 96, fmtY: fmt1, marks: [{ t: at(9, 0), label: '起床' }, { t: at(12, 0), label: '午饭' }] } },
  { name: 'emph', props: { label: '精力和心情 24 小时', emph: 'e', area: true, series: pair, t0: DAY0, t1: NOW, yMin: -0.5, yMax: 1, h: 96, fmtY: fmt1 } },
  { name: 'limit', props: { label: '每分钟帧耗时', series: [{ id: 'f', label: '帧耗时', pts: Array.from({ length: 30 }, (_, i) => [at(14, i), 9 + ((i * 7) % 11) / 2] as Pt) }], h: 110, now: at(14, 29), limit: { v: 16.7, label: '预算 16.7 ms' }, fmtY: (v) => (v == null ? '—' : v.toFixed(1)) } },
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
