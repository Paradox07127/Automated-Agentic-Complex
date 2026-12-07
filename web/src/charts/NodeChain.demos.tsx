import type { ChainNode, ChainSegment, NodeChainProps } from './NodeChain';

const DELIVERY: ChainNode[] = [
  { label: '产出', state: 'done', sub: '14:26' },
  { label: '送达', state: 'done', sub: '14:27' },
  { label: '查看', state: 'done', sub: '14:30' },
  { label: '决定', state: 'current', waiting: true, sub: '待处理' },
];
const DELIVERY_SEGS: ChainSegment[] = [
  { weight: 1, label: '1 m' },
  { weight: 3, label: '3 m' },
  { weight: 2, label: '等待 2 m', open: true },
];

export const NodeChainDemos: Array<{ name: string; props: NodeChainProps }> = [
  { name: 'delivery', props: { label: '交付状态', nodes: DELIVERY, segments: DELIVERY_SEGS } },
  { name: 'compact', props: { label: '交付状态', size: 'compact', nodes: DELIVERY, segments: DELIVERY_SEGS } },
  { name: 'broken', props: { label: '内核就绪', nodes: [{ label: '已安装', state: 'done' }, { label: '版本可用', state: 'done' }, { label: '已登录', state: 'broken', sub: '未登录' }, { label: '可运行', state: 'todo' }], recovery: '在终端执行 codex login' } },
  { name: 'desk', props: { label: '交付状态', size: 'desk', nodes: [{ label: '产出', state: 'done' }, { label: '送达', state: 'done' }, { label: '查看', state: 'todo' }, { label: '决定', state: 'todo' }] } },
  { name: 'accepted', props: { label: '交付状态', nodes: [{ label: '产出', state: 'done', sub: '14:26' }, { label: '送达', state: 'done', sub: '14:27' }, { label: '查看', state: 'done', sub: '14:30' }, { label: '已接受', state: 'ok', sub: '14:31' }], segments: [{ weight: 1, label: '1 m' }, { weight: 3, label: '3 m' }, { weight: 1, label: '1 m' }] } },
  { name: 'running', props: { label: '运行阶段', category: 'neutral', nodes: [{ label: '准备', state: 'done' }, { label: '执行', state: 'current', sub: '06:12', tip: '执行 │ 已 6 分 12 秒' }, { label: '验证', state: 'todo' }, { label: '结束', state: 'todo' }] } },
  { name: 'hooks', props: { label: 'Hook 链路', nodes: [{ label: '已安装', state: 'done' }, { label: '有回调', state: 'todo', sub: '还没有回调' }] } },
];
