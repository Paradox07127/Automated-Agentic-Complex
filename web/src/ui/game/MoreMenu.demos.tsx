import type { MoreMenuProps } from './MoreMenu';

// The ··· at the end of 总览's 这个角色包 strip.
export const MoreMenuDemos: Array<{ name: string; props: MoreMenuProps }> = [
  {
    name: 'kit',
    props: {
      label: '这个角色包',
      items: [
        { kind: 'item', label: '导出' },
        { kind: 'item', label: '卸载…', danger: true },
      ],
    },
  },
];
