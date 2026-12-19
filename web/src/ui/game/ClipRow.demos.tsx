import type { ClipRowProps } from './ClipRow';

export const ClipRowDemos: Array<{ name: string; props: ClipRowProps }> = [
  { name: 'game', props: { kind: 'game', icon: 'hand', name: '起身', length: '1.1s', onClick: () => undefined, onDragStart: () => undefined } },
  { name: 'own', props: { kind: 'own', icon: 'upload', name: '比心', tag: '动捕', length: '3.2s', onClick: () => undefined } },
];
