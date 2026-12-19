import type { TopicCellProps } from './TopicCell';

// The board's chat column: the default topic selected with its tag, then a topic with its time.
export const TopicCellDemos: Array<{ name: string; props: TopicCellProps }> = [
  { name: 'default', props: { title: '日常', sub: '桌面上和角色说的话都接在这里', tag: '默认', selected: true } },
  { name: 'time', props: { title: '应龙特勤队见面会', sub: '去了可不能白去啊，你得给我出点主意…', time: '14:02' } },
];
