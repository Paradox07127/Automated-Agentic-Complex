import type { CloseKeyProps } from './CloseKey';

export const CloseKeyDemos: Array<{ name: string; props: CloseKeyProps }> = [
  { name: 'default', props: { box: { width: 32, height: 32 }, onClick: () => undefined } },
  { name: 'small', props: { box: { width: 24, height: 24 }, label: '关闭', onClick: () => undefined } },
  { name: 'quit', props: { box: { width: 32, height: 32 }, label: '退出', icon: 'power', danger: true, onClick: () => undefined } },
  { name: 'quit-home', props: { box: { width: 46, height: 46 }, label: '退出', icon: 'power', danger: true, onClick: () => undefined } },
];
