import type { EffectTagProps } from './EffectTag';

export const EffectTagDemos: Array<{ name: string; props: EffectTagProps }> = [
  { name: 'backend', props: { target: 'backend' } },
  { name: 'character', props: { target: 'character' } },
  { name: 'pending', props: { target: 'character', pending: true } },
  { name: 'pending-backend', props: { target: 'backend', pending: true } },
];
