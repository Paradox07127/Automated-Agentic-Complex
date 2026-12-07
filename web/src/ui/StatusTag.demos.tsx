import type { StatusTagProps } from './StatusTag';

export const StatusTagDemos: Array<{ name: string; props: StatusTagProps }> = [
  { name: 'running', props: { state: 'running_tool' } },
  { name: 'waiting', props: { state: 'awaiting_approval' } },
  { name: 'waiting-count', props: { state: 'awaiting_approval', label: '◆ 待批准 │ 2 张' } },
  { name: 'review', props: { state: 'needs_review' } },
  { name: 'warning', props: { state: 'warning', label: '超出帧预算' } },
  { name: 'failed', props: { state: 'failed' } },
  { name: 'interrupted', props: { state: 'interrupted' } },
  { name: 'done', props: { state: 'succeeded' } },
  { name: 'queued', props: { state: 'queued' } },
  { name: 'icon-only', props: { state: 'running', iconOnly: true } },
];
