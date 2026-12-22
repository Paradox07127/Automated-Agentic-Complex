import type { ReceiptProps } from './Receipt';

export const ReceiptDemos: Array<{ name: string; props: ReceiptProps }> = [
  { name: 'ok', props: { children: '已批准' } },
  { name: 'answered', props: { children: '已回答：周五下午' } },
];
