import { formatRemaining } from '../../domain';
import type { DecisionBarProps } from './DecisionBar';

export const DecisionBarDemos: Array<{ name: string; props: DecisionBarProps }> = [
  { name: 'approval', props: { kind: 'approval', title: 'git push origin main', meta: formatRemaining(32), primary: { label: '批准', kbd: '⏎' }, secondary: [{ label: '拒绝', kbd: 'esc' }] } },
  { name: 'danger', props: { kind: 'approval', title: 'rm -rf build/', meta: formatRemaining(18), dangerous: true, primary: { label: '批准' }, secondary: [{ label: '拒绝', kbd: 'esc' }] } },
  { name: 'danger-hint', props: { kind: 'approval', title: 'rm -rf build/', dangerous: true, hint: true, primary: { label: '批准' }, secondary: [{ label: '拒绝', kbd: 'esc' }] } },
  {
    name: 'review',
    props: {
      kind: 'review',
      title: '复核 v2',
      meta: '未验证 │ 产物 0/2 已看',
      primary: { label: '接受 v2' },
      secondary: [{ label: '驳回' }],
      more: [{ kind: 'item', label: '复制路径' }],
    },
  },
];
