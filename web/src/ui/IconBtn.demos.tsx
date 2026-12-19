import type { IconBtnProps } from './IconBtn';

export const IconBtnDemos: Array<{ name: string; props: IconBtnProps }> = [
  { name: 'close', props: { icon: 'close', label: '关闭' } },
  { name: 'more', props: { icon: 'more', label: '更多操作', size: 'sm' } },
  { name: 'pressed', props: { icon: 'pin', label: '固定', pressed: true, size: 'sm' } },
  { name: 'close-sm', props: { icon: 'close', label: '关闭', size: 'sm' } },
  { name: 'expanded', props: { icon: 'more', label: '更多操作', expanded: true } },
  { name: 'round', props: { icon: 'plus', label: '新建', shape: 'round' } },
  { name: 'disc', props: { icon: 'help', label: '帮助', shape: 'disc' } },
  { name: 'disc-light', props: { icon: 'plus', label: '添加', shape: 'disc', tone: 'light' } },
  { name: 'disabled', props: { icon: 'refresh', label: '重新检测', disabled: true } },
  { name: 'disabled-reason', props: { icon: 'refresh', label: '重新检测', disabled: true, disabledReason: '后台服务未运行' } },
  { name: 'square', props: { icon: 'chevl', label: '往前', shape: 'square' } },
];
