import type { VersionMailProps } from './VersionMail';

const base = { title: '新界面、功能画布、用户插件', sub: '2026/12/20 · 开发版', count: 24, countLabel: '24 项', isNew: false, newLabel: '新的', onPress: () => undefined };

export const VersionMailDemos: Array<{ name: string; props: VersionMailProps }> = [
  { name: 'picked', props: { ...base, tag: '当前版本', selected: true } },
  { name: 'new', props: { ...base, title: '关闭的功能显示为带锁的键、免打扰移到桌面轮盘、语音可以取消下载', count: 4, countLabel: '4 项', isNew: true, selected: false } },
  { name: 'read', props: { ...base, selected: false } },
];
