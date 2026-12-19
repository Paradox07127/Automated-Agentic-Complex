import type { WikiTabsProps } from './WikiTabs';

const tabs: WikiTabsProps['tabs'] = [
  { id: 'about', label: '档案', sprite: 'narrate', mark: '有待确认' },
  { id: 'projects', label: '项目', sprite: 'backpack' },
  { id: 'activity', label: '活动记录', sprite: 'date', dormant: '屏幕感知没开' },
];

export const WikiTabsDemos: Array<{ name: string; props: WikiTabsProps }> = [
  { name: 'first', props: { tabs, value: 'about', label: '记忆视图', onChange: () => undefined } },
  { name: 'second', props: { tabs, value: 'projects', label: '记忆视图', onChange: () => undefined } },
];
