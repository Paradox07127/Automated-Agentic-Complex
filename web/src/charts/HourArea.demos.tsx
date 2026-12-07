import type { HourAreaProps } from './HourArea';

const DEMO_FG = [0, 0, 0, 0, 0, 0, 0, 0, 12, 48, 55, 52, 20, 35, 58, 54, 50, 41, 18, 0, 22, 35, 10, 0];
const DEMO_LINE = [0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 3, 5, 0, 6, 8, 5, 3, 2, 0, 2, 4, 1, 0, 0];
const wave = (f: (t: number) => number, until: number): Array<[number, number]> => Array.from({ length: Math.floor(until * 4) + 1 }, (_, q) => [q / 4, +f(q / 4).toFixed(3)]);

export const HourAreaDemos: Array<{ name: string; props: HourAreaProps }> = [
  { name: 'today', props: { label: '每小时在电脑前的分钟数', name: '在电脑前', unit: '分钟 / 小时', hours: DEMO_FG.map((v, k) => (k < 16 ? v : 0)), max: 60, now: 15 + 40 / 60, pauses: [[12.17, 12.83]], marks: [{ h: 15.5, label: '提醒 1 个' }], tip: (v) => `在电脑前 ${v} 分钟` } },
  { name: 'lines', props: { label: '每小时发言和精力、心情', name: '发言', unit: '句 / 小时', hours: DEMO_LINE, max: 10, lineRange: [-0.4, 1], lines: [{ id: 'e', label: '精力', pts: wave((t) => 0.55 + 0.25 * Math.sin((t - 9) / 4), 24) }, { id: 'v', label: '心情', dash: true, pts: wave((t) => 0.2 + 0.15 * Math.sin((t - 6) / 5), 24) }], tip: (v) => `发言 ${v} 句` } },
  { name: 'empty-day', props: { label: '每小时在电脑前的分钟数', name: '在电脑前', unit: '分钟 / 小时', hours: Array.from({ length: 24 }, () => 0), max: 60, tip: (v) => `在电脑前 ${v} 分钟` } },
];
