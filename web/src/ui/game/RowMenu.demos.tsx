import type { RowMenuProps } from './RowMenu';

// 称呼你's ··· in the persona mock, and a catchphrase's with a disabled restore.
export const RowMenuDemos: Array<{ name: string; props: RowMenuProps }> = [
  { name: 'restore', props: { label: '称呼你 的更多操作', items: [{ label: '恢复角色包原文', onSelect: () => undefined }], onClose: () => undefined } },
  {
    name: 'phrase',
    props: {
      label: '第 1 句 的更多操作',
      items: [
        { label: '编辑', onSelect: () => undefined },
        { label: '删除第 1 句', danger: true, onSelect: () => undefined },
        { label: '恢复角色包原文', disabled: true, reason: '和角色包原文一样', onSelect: () => undefined },
      ],
      onClose: () => undefined,
    },
  },
];
