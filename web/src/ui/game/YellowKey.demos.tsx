import type { YellowKeyProps } from './YellowKey';

export const YellowKeyDemos: Array<{ name: string; props: YellowKeyProps }> = [
  { name: 'preview', props: { label: '桌面预览', micro: 'Desktop' } },
  { name: 'save', props: { label: '保存', icon: 'check', micro: 'Commit' } },
  { name: 'saving', props: { label: '保存', icon: 'check', micro: 'Commit', busy: true } },
  { name: 'vertical', props: { label: '连播', micro: 'Setlist', vertical: true } },
  { name: 'shortcut', props: { label: '发送', icon: 'check', micro: 'Send', shortcut: '⌘↵' } },
  { name: 'vertical-shortcut', props: { label: '连播', micro: 'Setlist', vertical: true, shortcut: '⌘↵' } },
  { name: 'disabled',props: { label: '桌面预览', micro: 'Desktop', disabled: true, disabledReason: '桌面角色没有连上' } },
];
