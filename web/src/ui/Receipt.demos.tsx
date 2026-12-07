import type { ReceiptProps } from './Receipt';

const AT = new Date(2026, 10, 22, 12, 30).getTime();

export const ReceiptDemos: Array<{ name: string; props: ReceiptProps }> = [
  { name: 'ok', props: { children: '已批准', at: AT } },
  { name: 'answered', props: { children: '已回答：周五下午' } },
  { name: 'neutral', props: { tone: 'neutral', children: '已取消', at: AT } },
  { name: 'danger', props: { tone: 'danger', children: '没能送达决定', at: AT } },
];
