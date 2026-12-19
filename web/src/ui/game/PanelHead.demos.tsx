import { Btn } from '../Btn';
import { Icon } from '../Icon';
import type { PanelHeadProps } from './PanelHead';

export const PanelHeadDemos: Array<{ name: string; props: PanelHeadProps }> = [
  { name: 'plain', props: { title: '今天做的事' } },
  { name: 'count', props: { title: '待确认', count: 12 } },
  {
    name: 'right',
    props: {
      title: '各类用时',
      count: 5,
      right: (
        <Btn variant="text" size="sm">
          全部
        </Btn>
      ),
    },
  },
  { name: 'long', props: { title: '应用切换与前台窗口的按小时分布（最近七天）', count: 1024, right: '09:00–18:30' } },
  // The persona card's head (设定), the overview's 这个角色包 strip and the brief panel's 每小时 head.
  { name: 'doc', props: { title: '设定', icon: <Icon name="folder" size={16} /> } },
  { name: 'bar', props: { look: 'bar', title: '这个角色包', right: '⋯' } },
  { name: 'line', props: { look: 'line', title: '每小时' } },
];
