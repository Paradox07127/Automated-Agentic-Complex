import type { EffectTagProps } from './EffectTag';

export const EffectTagDemos: Array<{ name: string; props: EffectTagProps }> = [
  { name: 'character', props: { target: 'character' } },
  { name: 'pending', props: { target: 'character', pending: true } },
];
