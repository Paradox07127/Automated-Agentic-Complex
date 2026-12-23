import type { NodeChainProps } from './NodeChain';

export const NodeChainDemos: Array<{ name: string; props: NodeChainProps }> = [
  { name: 'broken', props: { label: 'AI 引擎就绪', nodes: [{ label: '已安装', state: 'done', tip: '已安装 │ 1.0' }, { label: '已登录', state: 'broken', sub: '未登录' }, { label: '可运行', state: 'unreachable' }] } },
];
