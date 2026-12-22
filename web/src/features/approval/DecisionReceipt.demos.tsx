import { NOW } from '../../mock/fixtures';
import { expiredNote } from './approvalView';
import type { DecisionReceiptProps } from './DecisionReceipt';

export const DecisionReceiptDemos: Array<{ name: string; props: DecisionReceiptProps }> = [
  { name: 'expired', props: { outcome: { kind: 'expired', at: NOW }, origin: 'hook', note: expiredNote('hook', 'Codex') } },
];
