import type { WatchDecoProps } from './WatchDeco';

const at = (width: number, height: number) => ({ position: 'absolute', left: 0, top: 0, width, height }) as const;

export const WatchDecoDemos: Array<{ name: string; props: WatchDecoProps }> = [
  { name: 'ring', props: { part: 'outRing', style: { ...at(160, 160), border: '1px solid currentColor', borderRadius: '50%', opacity: 0.4 } } },
  { name: 'triangle', props: { part: 'triangle', style: at(34, 34) } },
  { name: 'line', props: { part: 'arrowLineDown', style: at(194, 15) } },
];
