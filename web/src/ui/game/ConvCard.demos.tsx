import type { ConvCardProps } from './ConvCard';

// The board's kit cell (会话卡): the selected one running, the other with its time.
export const ConvCardDemos: Array<{ name: string; props: ConvCardProps }> = [
  { name: 'selected', props: { title: '周报整理', sub: '初步看是 10-27 那组改 HostLink 心跳超…', state: '执行中', selected: true, onPress: () => undefined } },
  { name: 'time', props: { title: '应龙特勤队见面会', sub: '去了可不能白去啊，你得给我出点主意…', time: '14:02', onPress: () => undefined } },
];
