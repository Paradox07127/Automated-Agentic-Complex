import type { GameTableProps, GameTableColumn, GameTableRow } from './GameTable';

const COLS: GameTableColumn[] = [
  { key: 'at', label: '时间', width: '56px' },
  { key: 'use', label: '用途', width: '72px' },
  { key: 'res', label: '结果', width: '96px' },
  { key: 'what', label: '写了什么', width: 'minmax(0, 1fr)' },
  { key: 'ms', label: '用时', width: '64px', opt: true },
  { key: 'model', label: '模型', width: 'minmax(80px, 0.6fr)', opt: true },
];

const ROWS: GameTableRow[] = [
  { id: 'r3', tone: 'run', cells: { at: '14:10', use: '后台整理', res: '进行中', what: '正在读 7 条来源…', ms: '—', model: 'gpt-5.5-mini' } },
  {
    id: 'r2',
    tone: 'fail',
    defaultOpen: true,
    cells: { at: '13:40', use: '后台整理', res: '校验没通过', what: '模型返回的条目缺少来源', ms: '12 s', model: 'gpt-5.5-mini' },
    body: '模型返回的 3 条里有 1 条没有来源，整批没有写入。',
    end: '生成记录 ›',
  },
  {
    id: 'r1',
    cells: { at: '13:12', use: '对话中', res: '已写入', what: '+3 新增 ～1 更新', ms: '8 s', model: 'gpt-5.5-mini' },
    body: '新增：喜欢在周五下午整理周报',
    end: '生成记录 ›',
  },
];

export const GameTableDemos: Array<{ name: string; props: GameTableProps }> = [
  { name: 'records', props: { label: '整理记录', columns: COLS, rows: ROWS, endWidth: '76px', selected: 'r1' } },
];
