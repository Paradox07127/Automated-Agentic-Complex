import type { MicroLabelProps, DiamondProps, BarcodeProps } from './Marks';

export const MicroLabelDemos: Array<{ name: string; props: MicroLabelProps }> = [
  { name: 'default', props: { children: 'Agentic Complex / Appearance' } },
  { name: 'short', props: { children: 'MOD CFG' } },
];

export const DiamondDemos: Array<{ name: string; props: DiamondProps }> = [
  { name: 'orange', props: { tone: 'orange' } },
  { name: 'yellow', props: { tone: 'yellow', size: 8 } },
  { name: 'white', props: { tone: 'white', size: 8 } },
  { name: 'hollow', props: { tone: 'hollow', size: 10 } },
];

export const BarcodeDemos: Array<{ name: string; props: BarcodeProps }> = [
  { name: 'row-end', props: { width: 34, height: 9, label: 'AGENTIC' } },
  { name: 'wide', props: { width: 64, height: 14 } },
];
