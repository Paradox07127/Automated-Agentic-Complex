import type { PopWinProps } from './PopWin';

// The board's desktop approval window (5 审批).
export const PopWinDemos: Array<{ name: string; props: PopWinProps }> = [
  { name: 'approval', props: { title: '运行命令', aside: '48 秒', children: 'Codex 想在「补桌面叠卡的设计说明」里运行' } },
];
