import type { NewsItem, NewsBannerProps } from './NewsBanner';

const noop = () => undefined;
const NEWS: NewsItem[] = [
  { kind: '提醒', title: '15:30 和设计组对一下评审', at: '15:30', go: noop },
  { kind: '交付', title: '整理构建脚本：测试全部通过', at: '14:02', go: noop },
];

export const NewsBannerDemos: Array<{ name: string; props: NewsBannerProps }> = [
  { name: 'home', props: { box: { width: 236, height: 60 }, items: NEWS, still: true } },
  { name: 'turning', props: { box: { width: 236, height: 60 }, items: NEWS } },
  { name: 'empty', props: { box: { width: 236, height: 60 }, items: [], still: true } },
  {
    name: 'unread',
    props: { box: { width: 320, height: 70 }, items: [{ kind: '消息', title: '构建跑完了，3 个测试没过', at: '14:21', go: noop }, ...NEWS], still: true, count: 3, onReadAll: noop },
  },
];
