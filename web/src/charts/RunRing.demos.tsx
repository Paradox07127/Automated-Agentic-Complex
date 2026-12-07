import type { RunRingProps } from './RunRing';

export const RunRingDemos: Array<{ name: string; props: RunRingProps }> = [
  { name: 'tool', props: { state: 'running_tool', phase: 'tool' } },
  { name: 'thinking', props: { state: 'thinking', phase: 'prepare', category: 'neutral' } },
  { name: 'verify', props: { state: 'verifying', phase: 'verify', size: 'desk' } },
  { name: 'waiting', props: { state: 'awaiting_approval', phase: 'awaiting', category: 'neutral' } },
  { name: 'error', props: { state: 'error' } },
  { name: 'succeeded', props: { state: 'succeeded' } },
  { name: 'interrupted', props: { state: 'interrupted' } },
  { name: 'queued', props: { state: 'queued' } },
];
