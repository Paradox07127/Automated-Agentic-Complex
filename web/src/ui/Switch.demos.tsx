import type { SwitchProps } from './Switch';

export const SwitchDemos: Array<{ name: string; props: SwitchProps }> = [
  { name: 'on', props: { checked: true, label: '开机登录后启动' } },
  { name: 'off', props: { checked: false, label: '系统通知' } },
  { name: 'disabled', props: { checked: false, label: '附上截图', disabled: true, disabledReason: '屏幕录制未允许' } },
  { name: 'disabled-on', props: { checked: true, label: '辅助功能', disabled: true, disabledReason: '由系统设置控制' } },
  { name: 'compact', props: { checked: true, label: '3D 手指', size: 'compact' } },
  { name: 'row', props: { checked: true, label: '使用电池供电时降低帧率', size: 'row' } },
  { name: 'row-off', props: { checked: false, label: '主动开口', size: 'row' } },
  { name: 'compact-off', props: { checked: false, label: '表情与眼神', size: 'compact' } },
];
