import type { DecoLayerProps } from './DecoLayer';

export const DecoLayerDemos: Array<{ name: string; props: DecoLayerProps }> = [
  { name: 'dark', props: {} },
  { name: 'paper', props: { tone: 'paper' } },
  // A character screen: ink, no lattice, no right mark, no contour circle.
  { name: 'char', props: { tone: 'paper', panel: true } },
];
