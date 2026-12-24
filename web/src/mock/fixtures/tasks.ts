import type { Task } from '../../domain';
import { fromWork } from '../../domain/adapt';
import { at } from './clock';
import { T1, T3, T4, T6 } from './ids';
import { WIRE_WORK } from './wire/work';

/**
 * What a page adds from `/feed` plan events: agentd's rows carry no steps. The fixtures apply them so demos show a page
 * that has been listening.
 */
const FEED: Record<string, Partial<Task>> = {
  [T1]: {
    steps: [
      { text: '读取提交记录', status: 'completed', since: at(14, 14, 20), detail: 'git log，142 条' },
      { text: '按目录归到项目', status: 'completed', since: at(14, 16), detail: '4 个项目' },
      { text: '写入第一版', status: 'completed', since: at(14, 19), detail: '已退回' },
      { text: '按项目重写为第二版', status: 'completed', since: at(14, 22, 20), detail: '2026-W44 周报.md' },
      { text: '生成提交统计表', status: 'in_progress', since: at(14, 26, 20) },
    ],
  },
  [T3]: {
    steps: [
      { text: '读取 10 月账单', status: 'completed', since: at(14, 26, 25) },
      { text: '按类别归类', status: 'completed', since: at(14, 28, 40) },
      { text: '汇总金额', status: 'in_progress', since: at(14, 30) },
      { text: '生成开销表', status: 'pending', since: null },
      { text: '自检', status: 'pending', since: null },
    ],
  },
  [T4]: {
    steps: [
      { text: '读取需求', status: 'completed', since: at(10, 40) },
      { text: '跑基准', status: 'completed', since: at(10, 40, 30) },
      { text: '写报告并自检', status: 'completed', since: at(10, 56, 30) },
    ],
  },
  [T6]: {
    steps: [
      { text: '读取需求', status: 'completed', since: at(10, 12) },
      { text: '下载索引', status: 'failed', since: at(10, 12, 15) },
    ],
  },
};

export const TASKS: Task[] = WIRE_WORK.map((w) => ({ ...fromWork(w), ...FEED[w.id] }));
