import type { StatusMarkProps } from './StatusMark';

export const StatusMarkDemos: Array<{ name: string; props: StatusMarkProps }> = [
  { name: 'wait', props: { shape: 'waiting', cap: '待批准 2', label: '待批准 2 项', onClick: () => {} } },
  { name: 'error', props: { shape: 'error', cap: '出错', label: '出错', onClick: () => {} } },
  { name: 'reminder', props: { shape: 'reminder', count: 1, label: '提醒 1 条', onClick: () => {} } },
  { name: 'unread', props: { shape: 'unread', count: 3, label: '未读 3 条', onClick: () => {} } },
  { name: 'report', props: { shape: 'report', label: '今日汇报', onClick: () => {} } },
  { name: 'morning', props: { shape: 'morning', label: '早安', onClick: () => {} } },
  { name: 'birthday', props: { shape: 'birthday', label: '生日', onClick: () => {} } },
  { name: 'offline', props: { shape: 'plug', label: '未接入', onClick: () => {} } },
  { name: 'offline-mirror', props: { shape: 'plug', label: '未接入', mirror: true, onClick: () => {} } },
  { name: 'listening', props: { shape: 'listening', small: true, label: '录音中' } },
  { name: 'working', props: { shape: 'working', small: true, label: '执行中' } },
  { name: 'watching', props: { shape: 'watching', small: true, label: '观察桌面' } },
  { name: 'focus', props: { shape: 'focus', small: true, count: 18, label: '专注 还剩 18 分钟' } },
  { name: 'background', props: { shape: 'background', small: true, count: 2, label: '后台任务 2 个' } },
  { name: 'load', props: { shape: 'load', small: true, label: '显卡负载高' } },
  { name: 'done', props: { shape: 'done', small: true, label: '已完成' } },
];
