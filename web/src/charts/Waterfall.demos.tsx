import type { TurnStage } from '../domain';
import type { WaterfallProps } from './Waterfall';

const stage = (name: string, start_ms: number, duration_ms: number, status: TurnStage['status']): TurnStage => ({ name, start_ms, duration_ms, status });
const MIN = 60_000;

export const WaterfallDemos: Array<{ name: string; props: WaterfallProps }> = [
  {
    name: 'turn',
    props: {
      label: '轮次瀑布',
      totalMs: 3100,
      rows: [
        { id: 'in', label: '接收输入', stages: [stage('接收输入', 0, 80, 'done')] },
        { id: 'ctx', label: '读取上下文', stages: [stage('读取上下文', 80, 300, 'done')] },
        { id: 'model', label: '模型调用', stages: [stage('模型调用', 380, 2400, 'done')] },
        { id: 'tts', label: '语音输出', stages: [stage('语音输出', 2780, 320, 'interrupted')] },
      ],
      marks: [{ atMs: 1240, label: '首字 1.24 s（模型后 0.86 s）' }, { atMs: 3100, label: '打断 │ ptt' }],
      selected: { row: 'model', index: 0 },
    },
  },
  {
    name: 'failed',
    props: { label: '运行瀑布', totalMs: 3 * MIN, terminal: 'failed', emph: 'g1', rows: [{ id: 'g1', label: '第 1 次', stages: [stage('准备', 0, 15_000, 'done'), stage('执行', 15_000, 165_000, 'failed')] }] },
  },
  {
    name: 'run-ok',
    props: {
      label: '运行瀑布',
      totalMs: 9 * MIN,
      terminal: 'ok',
      rows: [
        { id: 'g1', label: '第 1 次', terminal: 'failed', stages: [stage('准备', 0, 20_000, 'done'), stage('执行', 20_000, 100_000, 'failed')] },
        { id: 'g2', label: '第 2 次', stages: [stage('准备', 150_000, 15_000, 'done'), stage('执行', 165_000, 300_000, 'done'), stage('验证', 465_000, 60_000, 'done')] },
      ],
      ticks: [
        { row: 'g2', atMs: 170_000, durationMs: 41_000, label: 'Bash │ npm test', highlight: true },
        { row: 'g2', atMs: 260_000, durationMs: 6_000, label: 'Write │ report.md' },
      ],
    },
  },
  {
    name: 'current',
    props: { label: '运行瀑布', totalMs: 6 * MIN, table: false, rows: [{ id: 'g1', label: '第 1 次', terminal: 'failed', stages: [stage('准备', 0, 30_000, 'done'), stage('执行', 30_000, 60_000, 'failed')] }, { id: 'g2', label: '第 2 次', stages: [stage('准备', 100_000, 30_000, 'done'), stage('执行', 130_000, 230_000, 'current')] }] },
  },
  {
    name: 'table',
    props: { label: '轮次瀑布', totalMs: 900, table: true, rows: [{ id: 'obs', label: '观察摘要', stages: [stage('接收观察', 0, 40, 'done'), stage('模型调用', 40, 860, 'failed')] }] },
  },
];
