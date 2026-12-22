import { formatRemaining } from '../../domain';
import type { DecisionBarProps } from './DecisionBar';

export const DecisionBarDemos: Array<{ name: string; props: DecisionBarProps }> = [
  { name: 'approval', props: { meta: formatRemaining(32), primary: { label: '批准', kbd: '⏎' }, secondary: [{ label: '拒绝', kbd: 'esc' }] } },
  { name: 'danger', props: { meta: formatRemaining(18), dangerous: true, primary: { label: '批准' }, secondary: [{ label: '拒绝', kbd: 'esc' }] } },
  { name: 'danger-hint', props: { dangerous: true, hint: true, primary: { label: '批准' }, secondary: [{ label: '拒绝', kbd: 'esc' }] } },
];
