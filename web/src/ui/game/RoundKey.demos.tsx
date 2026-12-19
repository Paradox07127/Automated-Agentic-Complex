import type { RoundKeyProps } from './RoundKey';

export const RoundKeyDemos: Array<{ name: string; props: RoundKeyProps }> = [
  { name: 'back', props: { kind: 'back', label: '返回', onClick: () => undefined } },
  { name: 'close', props: { kind: 'close', label: '关闭', onClick: () => undefined } },
  { name: 'back-small', props: { kind: 'back', label: '返回', size: 32, onClick: () => undefined } },
  { name: 'close-small', props: { kind: 'close', label: '关闭', size: 32, onClick: () => undefined } },
];
