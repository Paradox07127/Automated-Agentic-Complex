import { Icon } from '../Icon';
import type { IndexCellProps } from './IndexCell';

export const IndexCellDemos: Array<{ name: string; props: IndexCellProps }> = [
  { name: 'rest', props: { icon: <Icon name="g-memory" size={20} />, label: '全部记忆', count: 128 } },
  { name: 'pressed', props: { icon: <Icon name="g-memory" size={20} />, label: '全部记忆', count: 128, pressed: true } },
  { name: 'pending', props: { icon: <Icon name="bell" size={20} />, label: '待确认', count: 3, pending: true } },
  { name: 'pending-pressed', props: { icon: <Icon name="bell" size={20} />, label: '待确认', count: 3, pending: true, pressed: true } },
  { name: 'no-count', props: { icon: <Icon name="star" size={20} />, label: '收藏' } },
  { name: 'unknown-count', props: { icon: <Icon name="g-file" size={20} />, label: '文件', count: '—' } },
];
