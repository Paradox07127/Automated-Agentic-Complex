import type { MissionHeadProps } from './MissionHead';

export const MissionHeadDemos: Array<{ name: string; props: MissionHeadProps }> = [
  { name: 'wait', props: { title: '进行中', count: 3 } },
  { name: 'many', props: { title: '角色在做', count: 128 } },
];
