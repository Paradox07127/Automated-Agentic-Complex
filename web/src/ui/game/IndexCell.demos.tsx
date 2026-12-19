import { Icon } from '../Icon';
import { Pill } from '../Pill';
import type { IndexCellProps } from './IndexCell';

// A grey figure on a light ground stands in for a wardrobe thumbnail.
const FIT = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 150 128"><rect width="150" height="128" fill="#6a6a68"/><circle cx="75" cy="38" r="18" fill="#c9c9c6"/><path d="M45 128q4-58 30-62t30 62z" fill="#c9c9c6"/></svg>')}`;

export const IndexCellDemos: Array<{ name: string; props: IndexCellProps }> = [
  { name: 'kit-rest', props: { label: '偏好', count: 6 } },
  { name: 'kit-on', props: { label: '待确认', count: 3, pressed: true } },
  { name: 'rest', props: { icon: <Icon name="g-memory" size={20} />, label: '全部记忆', count: 128 } },
  { name: 'pressed', props: { icon: <Icon name="g-memory" size={20} />, label: '全部记忆', count: 128, pressed: true } },
  { name: 'pending', props: { icon: <Icon name="bell" size={20} />, label: '待确认', count: 3, pending: true } },
  { name: 'pending-pressed', props: { icon: <Icon name="bell" size={20} />, label: '待确认', count: 3, pending: true, pressed: true } },
  { name: 'no-count', props: { icon: <Icon name="star" size={20} />, label: '收藏' } },
  { name: 'unknown-count', props: { icon: <Icon name="g-file" size={20} />, label: '文件', count: '—' } },
  { name: 'tag-source', props: { icon: <Icon name="g-file" size={20} />, label: '导入的动作', count: 12, tag: <Pill tone="info">MOD</Pill>, source: 'imported' } },
  { name: 'thumb', props: { thumb: FIT, label: '常服', source: 'own' } },
  { name: 'thumb-pressed', props: { thumb: FIT, label: '常服', source: 'own', pressed: true } },
  { name: 'thumb-imported', props: { thumb: FIT, label: '夏日泳装（导入的很长的名字）', tag: <Pill tone="info">MOD</Pill>, source: 'imported' } },
];
