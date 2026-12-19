import type { FoldProps } from './Fold';

const list = (n: number) => (
  <>
    {Array.from({ length: n }, (_, i) => (
      <span key={i}>第 {i + 1} 条：整理本周提交周报</span>
    ))}
  </>
);

export const FoldDemos: Array<{ name: string; props: FoldProps }> = [
  // The voice panel's 高级参数 fold (.cr-fold), collapsed as in the mock.
  { name: 'char-voice', props: { label: '高级参数', summary: '随机性、候选数、采样步数、引导强度，都是服务默认', rows: 4, children: list(4) } },
  { name: 'closed', props: { label: '做完了', count: 6, summary: '最近：生成 Metal 渲染基准报告 11:02', rows: 6, children: list(6) } },
  { name: 'auto-open', props: { label: '出错的', count: 4, autoOpen: true, rows: 4, children: list(4) } },
  { name: 'flat', props: { label: '提醒', count: 2, rows: 2, children: list(2) } },
  { name: 'right', props: { label: '原始记录', count: 12, summary: '12 行', rows: 12, right: '只存本机', children: list(5) } },
  { name: 'right-long', props: { label: '这个分组的名字很长很长，长到和右端的操作挤在同一行里放不下：上周五下午从共享文件夹里导入的全部动作、表情、配音和换装记录，以及它们各自在本机留下的原始文件、缩略图和导入日志，一共十二条，按导入时间从新到旧排', count: 12, rows: 12, right: '只存本机 │ 已同步', children: list(5) } },
  { name: 'info', props: { label: '语音模型', info: '占用是按同类机器实测给出的估计，不含桌面和渲染器自己的占用。', summary: '精简 │ Q4_K │ 约 3.5 GB 内存', rows: 6, right: '下载 2.5 GB', children: list(6) } },
  { name: 'head-info', props: { variant: 'head', label: '前一天的观察日报', info: '每天早上整理前一天看到的内容。', count: 3, rows: 8, children: list(8) } },
  { name: 'head', props: { variant: 'head', label: '前一天的观察日报', count: 3, summary: '看到 1 │ 卡住 1 │ 建议 1', rows: 8, head: { micro: 'Daily Report' }, children: list(8) } },
  { name: 'head-no-rule', props: { variant: 'head', label: '开发者项', count: '3/5', rule: false, rows: 5, children: list(5) } },
  { name: 'head-open', props: { variant: 'head', label: '进行中', count: 4, defaultOpen: true, rows: 4, head: { tone: 'running', micro: 'Running' }, children: list(4) } },
];
