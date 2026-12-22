import type { ChainNode, NodeChainProps } from './NodeChain';

const DELIVERY: ChainNode[] = [
  { label: '产出', state: 'done', sub: '14:26' },
  { label: '送达', state: 'done', sub: '14:27' },
  { label: '查看', state: 'done', sub: '14:30' },
  { label: '决定', state: 'current', waiting: true, sub: '待处理' },
];

export const NodeChainDemos: Array<{ name: string; props: NodeChainProps }> = [
  { name: 'delivery', props: { label: '交付状态', nodes: DELIVERY } },
  { name: 'compact', props: { label: '交付状态', size: 'compact', nodes: DELIVERY } },
  { name: 'broken', props: { label: 'AI 引擎就绪', nodes: [{ label: '已安装', state: 'done' }, { label: '版本可用', state: 'done' }, { label: '已登录', state: 'broken', sub: '未登录' }, { label: '可运行', state: 'todo' }] } },
  { name: 'accepted', props: { label: '交付状态', nodes: [{ label: '产出', state: 'done', sub: '14:26' }, { label: '送达', state: 'done', sub: '14:27' }, { label: '查看', state: 'done', sub: '14:30' }, { label: '已接受', state: 'ok', sub: '14:31' }] } },
  { name: 'running', props: { label: '运行阶段', nodes: [{ label: '准备', state: 'done' }, { label: '执行', state: 'current', sub: '06:12', tip: '执行 │ 已 6 分 12 秒' }, { label: '验证', state: 'todo' }, { label: '结束', state: 'todo' }] } },
  { name: 'hooks', props: { label: 'Hook 链路', nodes: [{ label: '已安装', state: 'done' }, { label: '有回调', state: 'todo', sub: '还没有回调' }] } },
];
