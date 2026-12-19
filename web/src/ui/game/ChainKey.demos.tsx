import type { ChainKeyProps } from './ChainKey';

export const ChainKeyDemos: Array<{ name: string; props: ChainKeyProps }> = [
  { name: 'default', props: { label: '动作编排', onClick: () => undefined } },
  { name: 'disabled', props: { label: '动作编排', onClick: () => undefined, disabledReason: '当前运行环境未接入角色渲染进程' } },
];
