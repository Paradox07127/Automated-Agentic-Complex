import type { YouPlateProps } from './YouPlate';

const base = { micro: 'YOU / PROFILE', empty: '还没记下你的称呼', label: '档案', onClick: () => undefined };

export const YouPlateDemos: Array<{ name: string; props: YouPlateProps }> = [
  { name: 'named', props: { ...base, name: '小林', note: '角色这样称呼你', pressed: false } },
  { name: 'pressed', props: { ...base, name: '小林', note: '角色这样称呼你', pressed: true } },
  { name: 'none', props: { ...base, name: null, note: '在对话里提一次就会记下', pressed: false } },
];
