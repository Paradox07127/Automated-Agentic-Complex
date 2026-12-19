import type { KVProps } from './KV';

export const KVDemos: Array<{ name: string; props: KVProps }> = [
  {
    name: 'run',
    props: {
      items: [
        { key: '状态', value: '进行中' },
        { key: '开始', value: '14:14' },
        { key: '工作目录', value: '~/Documents/账单', mono: true },
        { key: '命令', value: 'python3 -I summarize.py --month 2026-10', mono: true },
        { key: '退出码', value: null },
      ],
    },
  },
  {
    name: 'row',
    props: {
      look: 'row',
      items: [
        { key: '称呼你', value: '管理员' },
        { key: '角色生日', value: '10 月 29 日' },
        { key: '常用目录', value: '~/Documents/周报/2026', mono: true },
        { key: '口头禅', value: null },
      ],
    },
  },
  {
    name: 'row-columns',
    props: {
      look: 'row',
      columns: 2,
      items: [
        { key: '作者', value: '管理员' },
        { key: '版本', value: '1.2.0' },
        { key: '动作', value: '24 个' },
        { key: '表情', value: '12 个' },
        { key: '大小', value: '186 MB' },
      ],
    },
  },
  {
    name: 'list-columns',
    props: {
      columns: 2,
      items: [
        { key: '状态', value: '进行中' },
        { key: '开始', value: '14:14' },
        { key: '工作目录', value: '~/Documents/账单', mono: true },
        { key: '退出码', value: null },
      ],
    },
  },
];
