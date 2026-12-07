import type { CardProps } from './Card';

export const CardDemos: Array<{ name: string; props: CardProps }> = [
  { name: 'dark', props: { title: '今天', children: '截图 37/200 │ 外发云端 25 次' } },
  { name: 'slab', props: { variant: 'slab', title: '外发总览', right: '本次启动以来', children: '设置行和动作行的底' } },
  { name: 'delivery', props: { variant: 'delivery', title: '交付第 2 版', children: '2026-W44 周报.md │ 6.2 KB' } },
  { name: 'bare', props: { children: '没有卡头的面板' } },
];
