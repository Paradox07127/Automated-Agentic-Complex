import type { IconProps } from './Icon';

export const IconDemos: Array<{ name: string; props: IconProps }> = [
  { name: 'default', props: { name: 'check' } },
  { name: 'large', props: { name: 'kernel', size: 32 } },
  { name: 'undo', props: { name: 'undo', size: 24 } },
  { name: 'redo', props: { name: 'redo', size: 24 } },
];
