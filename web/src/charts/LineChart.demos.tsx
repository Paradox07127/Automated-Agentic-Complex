import type { Pt, LineChartProps } from './LineChart';

const at = (m: number) => new Date(2026, 9, 29, 14, m).getTime();
const base = { label: '后台进程内存', t0: at(0), t1: at(29), yMin: 200, yMax: 560, h: 110, fmtY: (v: number | null) => String(v ?? '—'), fmtT: (t: number) => String(new Date(t).getMinutes()), limits: [], st: 'ok', empty: '今天还没有数据' } as const;

export const LineChartDemos: Array<{ name: string; props: LineChartProps }> = [
  {
    name: 'limit-tones',
    props: {
      ...base,
      series: [{ id: 'm', label: '内存', pts: Array.from({ length: 30 }, (_, i): Pt => [at(i), 300 + ((i * 37) % 160)]) }],
      limits: [
        { v: 420, label: '注意 420 MB', name: '注意线', tone: 'warning' },
        { v: 500, label: '过高 500 MB', name: '过高线', tone: 'danger' },
      ],
    },
  },
  { name: 'empty', props: { ...base, series: [] } },
];
