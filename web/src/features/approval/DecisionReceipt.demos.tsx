import { NOW } from '../../mock/fixtures';
import { expiredNote } from './approvalView';
import type { DecisionReceiptProps } from './DecisionReceipt';

export const DecisionReceiptDemos: Array<{ name: string; props: DecisionReceiptProps }> = [
  { name: 'approved', props: { outcome: { kind: 'approved', at: NOW }, origin: 'hook', note: '' } },
  { name: 'expired', props: { outcome: { kind: 'expired', at: NOW }, origin: 'hook', note: expiredNote('hook', 'Codex') } },
  { name: 'elsewhere', props: { outcome: { kind: 'elsewhere', at: NOW - 60_000 }, origin: 'hook', note: '' } },
];
