import type { CornerKeyProps } from './CornerKey';

export const CornerKeyDemos: Array<{ name: string; props: CornerKeyProps }> = [
  { name: 'list', props: { kind: 'list', label: '全部角色', expanded: false, onClick: () => undefined } },
  { name: 'preview', props: { kind: 'preview', label: '隐藏界面', onClick: () => undefined } },
];
