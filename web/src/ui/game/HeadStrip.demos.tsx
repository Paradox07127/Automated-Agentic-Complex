import type { HeadStripProps } from './HeadStrip';

const pick = () => {};
const HEADS: HeadStripProps['heads'] = [
  { id: 'a', name: '祀', inUse: true },
  { id: 'b', name: '佩丽卡' },
  { id: 'c', name: '陈千语' },
];

export const HeadStripDemos: Array<{ name: string; props: HeadStripProps }> = [
  { name: 'current', props: { label: '角色', heads: HEADS, current: 'a', keys: true, onPick: pick, add: { label: '导入角色包', onClick: pick } } },
  { name: 'tabs', props: { label: '角色', tabs: true, heads: HEADS, current: 'b', onPick: pick } },
  { name: 'pending', props: { label: '角色', heads: HEADS, current: 'a', pending: 'c', onPick: pick } },
  { name: 'offline', props: { label: '角色', heads: HEADS, current: 'a', offline: true, onPick: pick } },
  { name: 'importing', props: { label: '角色', heads: [...HEADS, { id: 'd', name: '损坏的包', damaged: true }], current: 'a', importing: true, onPick: pick } },
  {
    name: 'many',
    props: { label: '角色', heads: Array.from({ length: 18 }, (_, i) => ({ id: `h${i}`, name: `角色 ${i + 1}`, inUse: i === 9 })), current: 'h9', onPick: pick },
  },
];
