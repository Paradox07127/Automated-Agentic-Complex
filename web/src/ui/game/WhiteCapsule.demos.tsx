import type { WhiteCapsuleProps } from './WhiteCapsule';

export const WhiteCapsuleDemos: Array<{ name: string; props: WhiteCapsuleProps }> = [
  { name: 'reset', props: { label: '恢复默认', icon: 'refresh' } },
  { name: 'show-all', props: { label: '全部显示', icon: 'eye' } },
  { name: 'accent', props: { label: '重启角色', icon: 'refresh', tone: 'accent' } },
  { name: 'dark', props: { label: '收起提示', icon: 'chev', tone: 'dark' } },
  { name: 'danger', props: { label: '退出', icon: 'power', tone: 'danger', size: 'sm' } },
  { name: 'small', props: { label: '重试', icon: 'refresh', tone: 'accent', size: 'sm' } },
  { name: 'large', props: { label: '桌面播放', icon: 'play', size: 'lg' } },
  { name: 'disabled', props: { label: '恢复默认', icon: 'refresh', disabled: true, disabledReason: '已是默认' } },
];
