import type { YellowKeyProps } from './YellowKey';

export const YellowKeyDemos: Array<{ name: string; props: YellowKeyProps }> = [
  { name: 'open-main', props: { label: '打开主窗口', icon: 'side', micro: 'Main' } },
  { name: 'shortcut', props: { label: '连播', micro: 'Setlist', shortcut: '⌘↵' } },
  { name: 'busy', props: { label: '保存', icon: 'check', micro: 'Commit', busy: true } },
  { name: 'disabled', props: { label: '打开主窗口', icon: 'side', micro: 'Main', disabled: true, disabledReason: '主窗口正在启动' } },
];
