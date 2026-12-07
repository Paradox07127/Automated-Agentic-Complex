import type { StatusRowProps } from './StatusRow';

export const StatusRowDemos: Array<{ name: string; props: StatusRowProps }> = [
  {
    name: 'default',
    props: {
      items: [
        { name: '后台', state: '运行中' },
        { name: '角色', state: '运行中' },
        { name: '语音', state: '连不上', failed: true },
      ],
    },
  },
];
