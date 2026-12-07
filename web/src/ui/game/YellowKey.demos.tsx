import type { YellowKeyProps } from './YellowKey';

export const YellowKeyDemos: Array<{ name: string; props: YellowKeyProps }> = [
  { name: 'preview', props: { label: '桌面预览', micro: 'Desktop' } },
  { name: 'save', props: { label: '保存', icon: 'check', micro: 'Commit' } },
  { name: 'saving', props: { label: '保存', icon: 'check', micro: 'Commit', busy: true } },
  { name: 'stop', props: { label: '停止', icon: 'stop', micro: 'Desktop', tone: 'white' } },
  { name: 'vertical', props: { label: '连播', micro: 'Setlist', vertical: true } },
  { name: 'disabled', props: { label: '桌面预览', micro: 'Desktop', disabled: true, disabledReason: '桌面角色没有连上' } },
  { name: 'block', props: { label: '打开主窗口', icon: 'side', micro: 'Home', block: true, hint: '⌘0' } },
];
