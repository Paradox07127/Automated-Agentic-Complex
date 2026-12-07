import { KV } from './KV';
import type { SheetProps } from './Sheet';

const task = (
  <KV
    items={[
      { key: '状态', value: '进行中' },
      { key: '开始', value: '14:14' },
      { key: '用时', value: '18 分' },
      { key: '工作目录', value: '~/Documents/账单', mono: true },
      { key: '运行 id', value: 'run_7f3a21', mono: true },
    ]}
  />
);

export const SheetDemos: Array<{ name: string; props: SheetProps }> = [
  { name: 'narrow', props: { open: true, title: '汇总 10 月开销表', children: task } },
  { name: 'wide', props: { open: true, title: '汇总 10 月开销表', width: 480, children: task } },
  { name: 'wider', props: { open: true, title: '生成记录', width: 640, children: task } },
  { name: 'close-only', props: { open: true, title: '任务', width: 420, head: 'close', children: task } },
  { name: 'close-label', props: { open: true, title: <>生成记录 <b className="num">12</b></>, closeLabel: '收起生成记录', children: task } },
  { name: 'docked', props: { open: false, title: '详情', width: 420, head: 'none', dockFrom: 0, children: task } },
];
