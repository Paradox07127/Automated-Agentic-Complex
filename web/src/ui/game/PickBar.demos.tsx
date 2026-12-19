import type { PickBarProps } from './PickBar';

export const PickBarDemos: Array<{ name: string; props: PickBarProps }> = [
  {
    name: 'default',
    props: {
      label: '多选',
      count: (
        <>
          已选<b>3</b>个
        </>
      ),
      actions: <button type="button">删除所选</button>,
    },
  },
];

export const PickBoxDemos: Array<{ name: string; props: import('./PickBar').PickBoxProps }> = [
  { name: 'empty', props: { picked: false } },
  { name: 'picked', props: { picked: true } },
  { name: 'locked', props: { picked: false, locked: true } },
];
