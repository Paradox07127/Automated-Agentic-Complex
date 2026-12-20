import { CountBadge } from '../CountBadge';
import type { NumBlockProps } from './NumBlock';

export const NumBlockDemos: Array<{ name: string; props: NumBlockProps }> = [
  { name: 'hours', props: { label: '专注时长', value: '5.2', unit: '小时', note: '比昨天多 40 分钟' } },
  { name: 'count', props: { label: '完成的任务', value: 14, note: '其中 3 个是角色主动做的' } },
  { name: 'warn', props: { label: '待处理', value: 6, note: '最早的已经等了 2 天', warn: true } },
  { name: 'badge', props: { label: '新记住的事', value: 3, badge: <CountBadge count={1} kind="square" label="新" /> } },
  { name: 'missing', props: { label: '屏幕使用', value: '—', note: '观察已关闭' } },
  { name: 'clickable', props: { label: '待处理', value: 6, note: '点开看是哪几件', onClick: () => undefined } },
];
