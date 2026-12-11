import { Btn } from './Btn';
import type { EmptyProps } from './Empty';

export const EmptyDemos: Array<{ name: string; props: EmptyProps }> = [
  { name: 'default', props: { title: '还没有对话', icon: 'send', action: <Btn variant="secondary" icon="plus">新对话</Btn> } },
  { name: 'filtered', props: { title: '没有符合筛选的任务', desc: '只看失败已打开', icon: 'tune', action: <Btn variant="ghost">清除筛选</Btn> } },
  { name: 'reason-only', props: { title: '今天还没有外发', icon: 'privacy' } },
  { name: 'compact', props: { title: '读不到进程状态', desc: '后台服务未运行，重启后会重新读', size: 'compact', action: <Btn size="sm" variant="secondary" icon="refresh">重试</Btn> } },
  { name: 'inline', props: { title: '今天没有提醒', inline: true } },
  { name: 'inline-action', props: { title: '没找到「周报」', desc: '只搜了做完的任务', inline: true, action: <Btn size="sm" variant="text">清除</Btn> } },
];
