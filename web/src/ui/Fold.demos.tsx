import type { FoldProps } from './Fold';

const list = (n: number) => (
  <>
    {Array.from({ length: n }, (_, i) => (
      <span key={i}>第 {i + 1} 条：整理本周提交周报</span>
    ))}
  </>
);

export const FoldDemos: Array<{ name: string; props: FoldProps }> = [
  { name: 'closed', props: { label: '做完了', count: 6, summary: '最近：生成 Metal 渲染基准报告 11:02', rows: 6, children: list(6) } },
  { name: 'auto-open', props: { label: '出错的', count: 4, autoOpen: true, rows: 4, children: list(4) } },
  { name: 'flat', props: { label: '提醒', count: 2, rows: 2, children: list(2) } },
  { name: 'right', props: { label: '原始记录', count: 12, summary: '12 行', rows: 12, right: '只存本机', children: list(5) } },
  { name: 'head', props: { variant: 'head', label: '前一天的观察日报', count: 3, summary: '看到 1 │ 卡住 1 │ 建议 1', rows: 8, head: { micro: 'Daily Report' }, children: list(8) } },
  { name: 'head-no-rule', props: { variant: 'head', label: '开发者项', count: '3/5', rule: false, rows: 5, children: list(5) } },
  { name: 'head-open', props: { variant: 'head', label: '进行中', count: 4, defaultOpen: true, rows: 4, head: { tone: 'running', micro: 'Running' }, children: list(4) } },
];
